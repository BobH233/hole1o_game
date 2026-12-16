// 真实 WebSocket 集成测试：仅昵称/防重名/刷新恢复、8 真人整局、重连安全、输入限流、清理、HTTP 同源。

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {
  COUNTDOWN_MS,
  LAST_FRAME,
  PLAYER_COLORS,
  applyDelta,
  createViewFromFull,
  type FullSnapshot,
  type ServerMessage,
} from '../../shared/protocol';
import { GameServer, decideBackpressure, type ClientConnection } from '../src/server';
import { ManualClock } from '../src/clock';
import { defaultTestConfig } from '../src/config';
import { mulberry32 } from '../src/layout';
import { LayoutPrepPool } from '../src/layoutWorkerHost';
import {
  TestClient,
  advanceDrained,
  createHarness,
  deterministicBytes,
  flush,
  makeEntity,
  place,
  testLayout,
  waitUntil,
  type Harness,
} from './helpers';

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

test('仅昵称建房/入房：中文保留、去首尾空白、拒绝空值、重名返回 NAME_TAKEN 后异名可入、颜色冲突自动分配、房间码归一化', async () => {
  const h = await createHarness();
  try {
    const host = await h.connect();
    // 空昵称/纯空白被拒，不创建房间
    await sendExpectError(host, { type: 'createRoom', name: '   ' }, 'INVALID_NAME');
    await sendExpectError(host, { type: 'createRoom', name: '' }, 'INVALID_NAME');
    assert.equal(h.server.rooms.size, 0);
    // 中文昵称去首尾空白，默认分配颜色
    const wp = host.waitForNew((m) => m.type === 'welcome' && m.requestId === 'c1');
    host.send({ type: 'createRoom', name: '  小明  ', requestId: 'c1' });
    await wp;
    await host.waitFor((m) => m.type === 'roomState' && m.members.length === 1);
    const code = host.roomId!;
    assert.equal(host.roomState!.members[0].name, '小明');
    assert.equal(host.roomState!.members[0].color, PLAYER_COLORS[0].id);

    // 房间内禁止重名：同名加入（含首尾空白）返回 NAME_TAKEN，不产生席位/不绑定连接
    const b = await h.connect();
    await sendExpectError(b, { type: 'joinRoom', code, name: '  ' }, 'INVALID_NAME');
    const dup = await sendExpectError(b, { type: 'joinRoom', code, name: ' 小明 ' }, 'NAME_TAKEN');
    assert.equal(dup.message, '昵称已被占用，请换一个');
    assert.equal(dup.roomId, code);
    assert.equal(b.welcome, null, '重名被拒的连接不获得席位');
    assert.equal(h.server.getRoom(code)!.humans.length, 1, '重名被拒后不产生席位');
    // 异名重试（仅昵称）加入：独立 playerId、自动分配空闲颜色，小写/空白房间码归一化
    const bp = b.waitFor((m) => m.type === 'welcome');
    b.send({ type: 'joinRoom', code: `  ${code.toLowerCase()}  `, name: '小华' });
    await bp;
    await host.waitFor((m) => m.type === 'roomState' && m.members.length === 2);
    await b.waitFor((m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2);
    assert.notEqual(b.playerId, host.playerId);
    assert.equal(b.roomState!.members.length, 2);
    assert.equal(b.roomState!.members.find((m) => m.playerId === b.playerId)!.name, '小华');
    assert.equal(b.roomState!.members.find((m) => m.playerId === b.playerId)!.color, b.roomState!.members[1].color);
    assert.equal(b.roomState!.members[1].name, '小华');
    assert.notEqual(b.roomState!.members[1].color, host.roomState!.members[0].color, '颜色冲突分配空闲色');

    // 第 3 人指定已被占用的 pink → 分配空闲色；第 4 人请求空闲色则按其请求
    const c = await h.connect();
    c.send({ type: 'joinRoom', code, name: '小红', color: 'pink' });
    await c.waitFor((m) => m.type === 'welcome');
    const d = await h.connect();
    d.send({ type: 'joinRoom', code, name: '小刚', color: PLAYER_COLORS[4].id });
    await d.waitFor((m) => m.type === 'welcome');
    // 明确等待每个连接各自收到 4 人成员列表后再做跨连接断言
    for (const cl of [host, b, c, d]) {
      await cl.waitFor((m) => m.type === 'roomState' && m.roomId === code && m.members.length === 4);
      assert.equal(cl.roomState!.members.length, 4);
      assert.ok(cl.roomState!.members.some((m) => m.playerId === cl.playerId), '成员列表包含自己');
    }
    const members = host.roomState!.members;
    const colors = members.map((m) => m.color);
    assert.equal(new Set(colors).size, 4, '四人颜色互不相同');
    assert.notEqual(members[2].color, PLAYER_COLORS[0].id);
    assert.equal(members[3].color, PLAYER_COLORS[4].id);
    assert.equal(members[2].name, '小红');
    // 各玩家身份独立
    assert.equal(new Set(members.map((m) => m.playerId)).size, 4);
    assert.equal(new Set(members.map((m) => m.name)).size, 4);
  } finally {
    await h.close();
  }
});

test('异名加入的两人独立控制：本地 ID 不同，各自输入只移动自己的洞', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openRoom(h, [{ name: '独立甲' }, { name: '独立乙' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const match = room.match!;
    const matchId = a.full!.matchId;
    assert.notEqual(a.playerId, b.playerId);
    assert.equal(a.full!.you.playerId, a.playerId);
    assert.equal(b.full!.you.playerId, b.playerId);
    assert.notEqual(a.full!.you.playerId, b.full!.you.playerId, '各自视角本地 ID 不同');
    const seatA = match.seats.find((s) => s.playerId === a.playerId)!;
    const seatB = match.seats.find((s) => s.playerId === b.playerId)!;
    assert.equal(seatA.name, '独立甲');
    assert.equal(seatB.name, '独立乙');
    assert.notEqual(seatA.name, seatB.name, '两名玩家昵称不同');
    assert.equal(a.full!.seats.filter((s) => s.name === '独立甲').length, 1);
    assert.equal(a.full!.seats.filter((s) => s.name === '独立乙').length, 1);
    // 空旷道路上控制
    const pA = { x: 0, z: 30 };
    const pB = { x: -36, z: 0 };
    place(match, seatA.index, pA.x, pA.z, { r: 1.0 });
    place(match, seatB.index, pB.x, pB.z, { r: 1.0 });
    await advanceDrained(h, 1);
    // 同一帧两人各自输入不同方向
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 1, moveX: 1, moveZ: 0 });
    b.send({ type: 'input', roomId: b.roomId!, matchId, seq: 1, moveX: 0, moveZ: 1 });
    await flush(5);
    await advanceDrained(h, 2);
    assert.ok(match.seats[seatA.index].x > pA.x, 'A 向右移动');
    assert.equal(match.seats[seatA.index].z, pA.z);
    assert.ok(match.seats[seatB.index].z > pB.z, 'B 向下移动');
    assert.equal(match.seats[seatB.index].x, pB.x);
    assert.equal(room.acks[a.playerId!], 1);
    assert.equal(room.acks[b.playerId!], 1);
    // 各自视图以本地 ID 找到自己的洞，且看得到对方
    assert.ok(a.view!.holes[a.playerId!].x > pA.x);
    assert.equal(a.view!.holes[b.playerId!].z > pB.z, true);
    assert.ok(b.view!.holes[b.playerId!].z > pB.z);
    assert.equal(b.view!.holes[a.playerId!].x > pA.x, true);
    assert.notEqual(a.view!.you.playerId, b.view!.you.playerId);
    assert.equal(a.viewMismatches, 0);
    assert.equal(b.viewMismatches, 0);
  } finally {
    await h.close();
  }
});

test('刷新恢复原席位：只能凭临时凭据重连；错误凭据/按昵称或 playerId 不能挤掉在线玩家；对局中同名不能抢席；可多次重连', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openRoom(h, [{ name: '重连甲' }, { name: '重连乙' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const match = room.match!;
    const matchId = a.full!.matchId;
    const seatA = match.seats.find((s) => s.playerId === a.playerId)!;
    place(match, seatA.index, 0, 30, { r: 1.0 });
    await advanceDrained(h, 2);

    // 1) 错误 token、无 token、用对方 token、仅昵称/playerId 均不能接管
    const attacker = await h.connect();
    await sendExpectError(
      attacker,
      { type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: 'deadbeef' },
      'INVALID_TOKEN',
    );
    await sendExpectError(
      attacker,
      { type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId! } as unknown as Parameters<TestClient['send']>[0],
      'BAD_MESSAGE',
    );
    await sendExpectError(
      attacker,
      { type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: b.token! },
      'INVALID_TOKEN',
    );
    await sendExpectError(
      attacker,
      { type: 'joinRoom', code: a.roomId!, name: '重连甲' },
      'ROOM_STARTED',
    );
    await sendExpectError(
      attacker,
      { type: 'joinRoom', code: a.roomId!, name: '重连甲', reconnectToken: a.token! } as unknown as Parameters<TestClient['send']>[0],
      'ROOM_STARTED',
    );
    // 现有在线玩家未被挤掉，仍可操作
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    await advanceDrained(h, 1);
    assert.equal(a.closed, false);
    assert.ok(match.seats[seatA.index].x > 0, '原连接继续控制');
    assert.equal(room.humans.length, 2);
    assert.equal(match.seats.length, 2);
    assert.equal(attacker.full, null);

    // 2) 正确凭据（新连接模拟刷新页面）→ 原席位、原 playerId、原角色、旧连接被替换
    const a2 = await h.connect();
    const fp2 = a2.waitFor((m) => m.type === 'full');
    a2.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
    await flush(4);
    await advanceDrained(h, 1);
    const full2 = (await fp2) as FullSnapshot;
    await flush();
    assert.equal(full2.you.playerId, a.playerId);
    assert.equal(full2.matchId, matchId);
    assert.equal(full2.you.spectator, false);
    assert.equal(full2.holes.find((x) => x.id === a.playerId)!.x, match.getHoles().find((x) => x.id === a.playerId)!.x);
    assert.equal(room.humans.length, 2);
    assert.equal(match.seats.length, 2);
    await a.waitClose(2000);
    assert.equal(a.closed, true);
    assert.equal(room.hostId, a.playerId, '在线替换连接不改变房主');
    // 新连接继续控制同一洞
    const xBefore = match.seats[seatA.index].x;
    a2.send({ type: 'input', roomId: a.roomId!, matchId, seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    await advanceDrained(h, 1);
    assert.ok(match.seats[seatA.index].x > xBefore);

    // 3) 再次刷新（第二次重连）仍恢复同一席位
    const a3 = await h.connect();
    const fp3 = a3.waitFor((m) => m.type === 'full');
    a3.send({ type: 'reconnect', roomId: a.roomId!, matchId, playerId: a.playerId!, reconnectToken: a.token! });
    await flush(4);
    await advanceDrained(h, 1);
    const full3 = (await fp3) as FullSnapshot;
    await flush();
    assert.equal(full3.you.playerId, a.playerId);
    assert.equal(full3.matchId, matchId);
    assert.equal(full3.you.lastProcessedSeq, 0);
    await a2.waitClose(2000);
    assert.equal(room.humans.length, 2);
    assert.equal(room.humans.filter((x) => x.name === '重连甲').length, 1);
    assert.equal(room.humans.filter((x) => x.name === '重连乙').length, 1);
    assert.equal(room.humans.find((x) => x.playerId === a.playerId)!.name, '重连甲', '多次重连后保留原昵称');
    assert.equal(room.humans.find((x) => x.playerId === b.playerId)!.name, '重连乙');
    assert.equal(match.seats.length, 2);

    // 4) 大厅阶段掉线席位已释放，不能凭旧 token 重连，只能重新加入
    const [c, d] = await openRoom(h, [{ name: '大厅A' }, { name: '大厅B' }]);
    await c.close();
    await waitUntil(() => h.server.getRoom(c.roomId!)?.humans.length === 1);
    const c2 = await h.connect();
    await sendExpectError(
      c2,
      { type: 'reconnect', roomId: c.roomId!, matchId: 'm_x', playerId: c.playerId!, reconnectToken: c.token! },
      'NOT_RECONNECTABLE',
    );
    c2.send({ type: 'joinRoom', code: c.roomId!, name: '大厅A' });
    await c2.waitFor((m) => m.type === 'welcome');
    assert.notEqual(c2.playerId, c.playerId, '重新加入是新席位/新身份');
    void d;
  } finally {
    await h.close();
  }
});

test('主动退出对局直接交给 AI，清除凭据；大厅离开释放席位并转交房主', async () => {
  const h = await createHarness();
  try {
    const [a, b, c] = await openRoom(h, [{ name: 'A' }, { name: 'B' }, { name: 'C' }]);
    await readyAll(h, [a, b, c]);
    await startToFull(h, a, [a, b, c]);
    const room = h.server.getRoom(a.roomId!)!;
    const matchId = a.full!.matchId;
    await advanceDrained(h, 3);
    const seatB = room.match!.seats.find((s) => s.playerId === b.playerId)!;
    place(room.match!, seatB.index, 0, 30, { r: 1.5, score: 200 });
    await advanceDrained(h, 1);
    // B 主动退出
    const lp = b.waitForNew((m) => m.type === 'left' && m.roomId === a.roomId);
    b.send({ type: 'leave', roomId: a.roomId!, matchId });
    await flush(4);
    await advanceDrained(h, 1);
    await lp;
    await flush();
    assert.equal(b.left, true);
    assert.equal(room.humans.some((x) => x.playerId === b.playerId), false);
    const seatBAfter = room.match!.seats[seatB.index];
    assert.equal(seatBAfter.aiControlled, true, '主动退出直接交给 AI');
    assert.equal(seatBAfter.isHuman, true, '仍保留原席位身份');
    assert.equal(seatBAfter.score, 200, '沿用原分数');
    assert.equal(seatBAfter.r, 1.5, '沿用原体型');
    assert.equal(room.match!.tick, 4);
    // 退出者凭据失效，不能重连
    const b2 = await h.connect();
    await sendExpectError(
      b2,
      { type: 'reconnect', roomId: a.roomId!, matchId, playerId: b.playerId!, reconnectToken: b.token! },
      'INVALID_TOKEN',
    );
    // 退出后的 B 可创建新房间
    const bp = b.waitForNew((m) => m.type === 'welcome');
    b.send({ type: 'createRoom', name: '新开始' });
    await bp;
    assert.notEqual(b.roomId, a.roomId);
    // 大厅离开：释放席位并转交房主
    const room2 = h.server.getRoom(b.roomId!)!;
    const c2 = await h.connect();
    c2.send({ type: 'joinRoom', code: room2.code, name: 'C2' });
    await c2.waitFor((m) => m.type === 'welcome');
    const lp2 = b.waitForNew((m) => m.type === 'left');
    b.send({ type: 'leave', roomId: room2.code });
    await lp2;
    await c2.waitFor((m) => m.type === 'roomState' && m.members.length === 1 && m.hostId === c2.playerId);
    assert.equal(h.server.getRoom(room2.code)!.hostId, c2.playerId);
    // 最后一人离开 → 房间关闭清理
    const lp3 = c2.waitForNew((m) => m.type === 'left');
    c2.send({ type: 'leave', roomId: room2.code });
    await lp3;
    await waitUntil(() => h.server.getRoom(room2.code) === undefined);
    assert.equal(h.server.rooms.has(room2.code), false);
    void c;
  } finally {
    await h.close();
  }
});

test('对局中主动 leave 后立即关闭 socket：下一权威帧仍生效（AI 接管、凭据失效、房主转交、最后真人离房回收）', async () => {
  const h = await createHarness();
  try {
    const [host, guest, third] = await openRoom(h, [{ name: '房主' }, { name: '客人' }, { name: '第三人' }]);
    await readyAll(h, [host, guest, third]);
    await startToFull(h, host, [host, guest, third]);
    const room = h.server.getRoom(host.roomId!)!;
    const matchId = host.full!.matchId;
    await advanceDrained(h, 3);
    const seatHost = room.match!.seats.find((s) => s.playerId === host.playerId)!;
    place(room.match!, seatHost.index, 0, 30, { r: 1.4, score: 180 });
    await advanceDrained(h, 1);
    const beforeTick = room.match!.tick;
    // 模拟真实前端：session.leaveRoom() 发送 leave 后立刻 resetToEntry 关闭底层 WS
    host.send({ type: 'leave', roomId: host.roomId!, matchId });
    host.ws.close();
    await host.waitClose(2000);
    await waitUntil(
      () =>
        room.frameControls.length === 1 &&
        room.pendingDisconnects.includes(seatHost.index) &&
        room.humans.find((m) => m.playerId === host.playerId)?.conn === null,
    );
    // 下一权威帧必须按主动退出生效，而不是普通断线
    await advanceDrained(h, 1);
    assert.equal(room.match!.tick, beforeTick + 1);
    const seatAfter = room.match!.seats[seatHost.index];
    assert.equal(seatAfter.aiControlled, true, '主动退出在下一帧立即交给 AI');
    assert.equal(seatAfter.takenOverAtFrame, beforeTick + 1);
    assert.equal(seatAfter.isHuman, true);
    assert.equal(seatAfter.score, 180);
    assert.equal(seatAfter.r, 1.4);
    assert.equal(seatAfter.offline, false);
    assert.equal(seatAfter.disconnectFrame, null);
    assert.equal(room.humans.some((m) => m.playerId === host.playerId), false, '退出者离开成员列表');
    assert.equal(room.hostId, guest.playerId, '房主转交给最早加入的在线真人');
    assert.equal(room.pendingDisconnects.length, 0);
    // 退出者凭据失效：不能凭旧 token 重连
    const hostAgain = await h.connect();
    await sendExpectError(
      hostAgain,
      {
        type: 'reconnect',
        roomId: room.code,
        matchId,
        playerId: host.playerId!,
        reconnectToken: host.token!,
      },
      'INVALID_TOKEN',
    );

    // 最后一名真人（其余席位已交给 AI）主动退出并立即关 socket → 下一帧回收无人房间
    const [lastA, lastB] = await openRoom(h, [{ name: '最后A' }, { name: '最后B' }]);
    await readyAll(h, [lastA, lastB]);
    await startToFull(h, lastA, [lastA, lastB]);
    const room2 = h.server.getRoom(lastA.roomId!)!;
    const matchId2 = lastA.full!.matchId;
    await advanceDrained(h, 2);
    const seatB = room2.match!.seats.find((s) => s.playerId === lastB.playerId)!;
    const leftB = lastB.waitForNew((m) => m.type === 'left' && m.roomId === room2.code);
    lastB.send({ type: 'leave', roomId: room2.code, matchId: matchId2 });
    await flush(4);
    await advanceDrained(h, 1);
    await leftB;
    await flush();
    assert.equal(room2.match!.seats[seatB.index].aiControlled, true);
    assert.equal(h.server.getRoom(room2.code), room2, '仍有一名在线真人时保留房间');
    const seatA = room2.match!.seats.find((s) => s.playerId === lastA.playerId)!;
    lastA.send({ type: 'leave', roomId: room2.code, matchId: matchId2 });
    lastA.ws.close();
    await lastA.waitClose(2000);
    await waitUntil(
      () =>
        room2.frameControls.length === 1 &&
        room2.pendingDisconnects.includes(seatA.index) &&
        room2.humans.find((m) => m.playerId === lastA.playerId)?.conn === null,
    );
    await advanceDrained(h, 1);
    assert.equal(room2.match!.seats[seatA.index].aiControlled, true, '回收前最后席位仍按主动退出交给 AI');
    assert.equal(room2.deleted, true, '最后一名真人主动退出（socket 已关）下一帧立即回收房间');
    assert.equal(h.server.getRoom(room2.code), undefined);
    void third;
  } finally {
    await h.close();
  }
});

test('普通断线反例：未发送 leave 仍只标记离线并保留 15 秒重连宽限，不提前 AI 接管', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const matchId = a.full!.matchId;
    await advanceDrained(h, 3);
    const seatB = room.match!.seats.find((s) => s.playerId === b.playerId)!;
    const memberB = room.humans.find((m) => m.playerId === b.playerId)!;
    place(room.match!, seatB.index, 0, 30, { r: 1.2, score: 120 });
    const beforeTick = room.match!.tick;
    await b.close(); // 仅关闭 socket，不发送 leave
    await waitUntil(() => memberB.conn === null && room.pendingDisconnects.includes(seatB.index));
    assert.equal(room.frameControls.length, 0, '普通断线不产生 leave 控制项');
    await advanceDrained(h, 1);
    const D = beforeTick + 1;
    assert.equal(room.match!.tick, D);
    assert.equal(room.match!.seats[seatB.index].offline, true, '普通断线按帧初断线处理');
    assert.equal(room.match!.seats[seatB.index].disconnectFrame, D);
    assert.equal(room.match!.seats[seatB.index].aiControlled, false, '普通断线不立即交给 AI');
    assert.equal(room.match!.seats[seatB.index].score, 120);
    assert.equal(room.humans.some((m) => m.playerId === b.playerId), true, '保留成员席位与重连凭据');
    await advanceDrained(h, 20, 10);
    assert.equal(room.match!.seats[seatB.index].offline, true);
    assert.equal(room.match!.seats[seatB.index].aiControlled, false, '宽限期内不自动 AI 接管');
    assert.equal(room.humans.some((m) => m.playerId === b.playerId), true);
    // 宽限内仍可凭原 token 重连恢复控制
    const b2 = await h.connect();
    const fp = b2.waitFor((m) => m.type === 'full' && m.matchId === matchId);
    b2.send({
      type: 'reconnect',
      roomId: room.code,
      matchId,
      playerId: b.playerId!,
      reconnectToken: b.token!,
    });
    await flush(4);
    await advanceDrained(h, 1);
    const full = (await fp) as FullSnapshot;
    await flush();
    assert.equal(full.you.playerId, b.playerId);
    assert.equal(full.you.spectator, false);
    assert.equal(room.match!.seats[seatB.index].offline, false);
    assert.equal(room.match!.seats[seatB.index].disconnectFrame, null);
    assert.equal(room.match!.seats[seatB.index].aiControlled, false);
    assert.equal(room.humans.find((m) => m.playerId === b.playerId)!.conn !== null, true);
  } finally {
    await h.close();
  }
});

test('leave/重连接管竞态：旧连接迟到 leave 不误伤接管后的新页；leave 先受理时同帧 reconnect 凭据失效', async () => {
  const h = await createHarness();
  try {
    // 1) 重连先入帧队列，旧连接随后发送 leave 并立即关闭：新页先接管，旧 leave 必须被忽略
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const matchId = a.full!.matchId;
    await advanceDrained(h, 2);
    const seatB = room.match!.seats.find((s) => s.playerId === b.playerId)!;
    place(room.match!, seatB.index, 0, 30, { r: 1.1, score: 90 });
    const b2 = await h.connect();
    const fullP = b2.waitFor((m) => m.type === 'full' && m.matchId === matchId);
    b2.send({
      type: 'reconnect',
      roomId: room.code,
      matchId,
      playerId: b.playerId!,
      reconnectToken: b.token!,
    });
    await waitUntil(() => room.frameControls.some((c) => c.kind === 'reconnect'));
    // 旧连接迟到的 leave（受理早于帧，却晚于重连请求）并立刻关 socket
    b.send({ type: 'leave', roomId: room.code, matchId });
    b.ws.close();
    await b.waitClose(2000);
    await waitUntil(
      () =>
        room.frameControls.some((c) => c.kind === 'leave') &&
        room.pendingDisconnects.includes(seatB.index) &&
        room.humans.find((m) => m.playerId === b.playerId)?.conn === null,
    );
    await advanceDrained(h, 1);
    const full = (await fullP) as FullSnapshot;
    await flush();
    assert.equal(full.you.playerId, b.playerId);
    assert.equal(full.you.spectator, false, '新页面在接管帧恢复控制');
    assert.equal(room.match!.seats[seatB.index].offline, false);
    assert.equal(room.match!.seats[seatB.index].aiControlled, false, '旧连接迟到 leave 不得把新页面交给 AI');
    assert.equal(room.humans.some((m) => m.playerId === b.playerId), true, '新页面仍在成员列表');
    assert.equal(room.match!.seats[seatB.index].score, 90);
    // 新页面下一帧可正常提交输入（旧 leave 未移除/降级为观战）
    b2.send({ type: 'input', roomId: room.code, matchId, seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    await advanceDrained(h, 1);
    assert.equal(room.acks[b.playerId!], 1, '接管后的新连接继续控制席位');
    assert.equal(room.match!.seats[seatB.index].aiControlled, false);

    // 2) leave 先受理（socket 随后关闭），同帧晚到的 reconnect 不得复活凭据/夺回席位
    const [c, d] = await openRoom(h, [{ name: 'C' }, { name: 'D' }]);
    await readyAll(h, [c, d]);
    await startToFull(h, c, [c, d]);
    const room2 = h.server.getRoom(c.roomId!)!;
    const matchId2 = c.full!.matchId;
    await advanceDrained(h, 2);
    const seatD = room2.match!.seats.find((s) => s.playerId === d.playerId)!;
    const beforeTick = room2.match!.tick;
    d.send({ type: 'leave', roomId: room2.code, matchId: matchId2 });
    d.ws.close();
    await d.waitClose(2000);
    await waitUntil(
      () =>
        room2.frameControls.some((ctrl) => ctrl.kind === 'leave') &&
        room2.pendingDisconnects.includes(seatD.index) &&
        room2.humans.find((m) => m.playerId === d.playerId)?.conn === null,
    );
    // 成员尚未被删除，凭据此时仍通过受理校验并进入同帧队列；但帧内顺序在 leave 之后
    const d2 = await h.connect();
    const invalidP = d2.waitForNew((m) => m.type === 'error' && m.code === 'INVALID_TOKEN');
    d2.send({
      type: 'reconnect',
      roomId: room2.code,
      matchId: matchId2,
      playerId: d.playerId!,
      reconnectToken: d.token!,
    });
    await waitUntil(() => room2.frameControls.filter((ctrl) => ctrl.kind === 'reconnect').length === 1);
    await advanceDrained(h, 1);
    await invalidP;
    await flush();
    assert.equal(room2.match!.tick, beforeTick + 1);
    assert.equal(room2.match!.seats[seatD.index].aiControlled, true, '受理顺序：leave 先于同帧 reconnect 生效');
    assert.equal(room2.match!.seats[seatD.index].takenOverAtFrame, beforeTick + 1);
    assert.equal(room2.humans.some((m) => m.playerId === d.playerId), false, '退出者已离开成员列表');
    assert.equal(d2.full, null, '迟到重连不获得全量/席位');
    // 凭据确实失效：另开连接重连直接 INVALID_TOKEN
    const d3 = await h.connect();
    await sendExpectError(
      d3,
      {
        type: 'reconnect',
        roomId: room2.code,
        matchId: matchId2,
        playerId: d.playerId!,
        reconnectToken: d.token!,
      },
      'INVALID_TOKEN',
    );
  } finally {
    await h.close();
  }
});

test('同连接帧间流水线 reconnect+带凭据 leave：下一帧按先重连后离房生效，socket 保持打开或立即关闭均释放席位交给 AI', async () => {
  for (const closeImmediately of [false, true]) {
    const h = await createHarness();
    try {
      const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
      await readyAll(h, [a, b]);
      await startToFull(h, a, [a, b]);
      const room = h.server.getRoom(a.roomId!)!;
      const matchId = a.full!.matchId;
      await advanceDrained(h, 2);
      const seatB = room.match!.seats.find((s) => s.playerId === b.playerId)!;
      const memberB = room.humans.find((m) => m.playerId === b.playerId)!;
      place(room.match!, seatB.index, 0, 30, { r: 1.2, score: 140 });

      const b2 = await h.connect();
      const leftP = closeImmediately ? null : b2.waitFor((m) => m.type === 'left' && m.roomId === room.code);
      b2.send({ type: 'reconnect', roomId: room.code, matchId, playerId: b.playerId!, reconnectToken: b.token! });
      b2.send({ type: 'leave', roomId: room.code, matchId, playerId: b.playerId!, reconnectToken: b.token! });
      if (closeImmediately) b2.ws.close();
      await waitUntil(() => room.frameControls.some((c) => c.kind === 'leave'));
      if (closeImmediately) {
        await b2.waitClose(2000);
        await waitUntil(() => memberB.conn === null);
      }
      await advanceDrained(h, 1);
      if (leftP) await leftP;
      await flush();
      assert.equal(room.humans.some((m) => m.playerId === b.playerId), false, `同连接 leave 生效（close=${closeImmediately}）`);
      assert.equal(room.match!.seats[seatB.index].aiControlled, true, `主动离房直接交给 AI（close=${closeImmediately}）`);
      assert.equal(room.match!.seats[seatB.index].score, 140);
      if (closeImmediately) assert.equal(memberB.conn, null);
      assert.equal(room.match!.seats[seatB.index].offline, false);

      // 退出者凭据失效，不能重连。
      const stale = await h.connect();
      await sendExpectError(
        stale,
        { type: 'reconnect', roomId: room.code, matchId, playerId: b.playerId!, reconnectToken: b.token! },
        'INVALID_TOKEN',
      );
    } finally {
      await h.close();
    }
  }
});

test('旧连接 leave 在 socket 保持打开或立即关闭时均不破坏新页面接管；同连接正常重连仍可接管', async () => {
  for (const closeOldImmediately of [false, true]) {
    const h = await createHarness();
    try {
      const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
      await readyAll(h, [a, b]);
      await startToFull(h, a, [a, b]);
      const room = h.server.getRoom(a.roomId!)!;
      const matchId = a.full!.matchId;
      await advanceDrained(h, 2);
      const seatB = room.match!.seats.find((s) => s.playerId === b.playerId)!;
      place(room.match!, seatB.index, 0, 30, { r: 1.1, score: 90 });

      const b2 = await h.connect();
      const fullP = b2.waitFor((m) => m.type === 'full' && m.matchId === matchId);
      b2.send({ type: 'reconnect', roomId: room.code, matchId, playerId: b.playerId!, reconnectToken: b.token! });
      await waitUntil(() => room.frameControls.some((c) => c.kind === 'reconnect'));
      // 旧连接在新页面重连已排队后发送 leave；可选择立即关闭或保持 socket 打开。
      b.send({ type: 'leave', roomId: room.code, matchId });
      if (closeOldImmediately) b.ws.close();
      await waitUntil(() => room.frameControls.some((c) => c.kind === 'leave'));
      if (closeOldImmediately) await b.waitClose(2000);

      await advanceDrained(h, 1);
      const full = (await fullP) as FullSnapshot;
      await flush();
      assert.equal(full.you.playerId, b.playerId);
      assert.equal(full.you.spectator, false, `新页面恢复控制（closeOld=${closeOldImmediately}）`);
      assert.equal(room.match!.seats[seatB.index].aiControlled, false, `旧 leave 不得交给 AI（closeOld=${closeOldImmediately}）`);
      assert.equal(room.match!.seats[seatB.index].offline, false);
      assert.equal(room.humans.some((m) => m.playerId === b.playerId), true);
      if (closeOldImmediately) {
        assert.equal(b.closed, true);
      } else {
        await b.waitClose(2000);
        assert.equal(b.closeCode, 4001, '保持打开的旧连接被 4001 replaced 关闭');
      }
      // 接管后的新连接继续控制席位。
      b2.send({ type: 'input', roomId: room.code, matchId, seq: 1, moveX: 1, moveZ: 0 });
      await flush(4);
      await advanceDrained(h, 1);
      assert.equal(room.acks[b.playerId!], 1, '接管后的新连接继续控制席位');
      assert.equal(room.match!.seats[seatB.index].aiControlled, false);
    } finally {
      await h.close();
    }
  }
});

test('满 8 名真人 WS 整局：真实连接从建房到结算、重连、重复结算幂等、原房再来一局（新局 ID/种子）', async () => {
  const h = await createHarness();
  try {
    const players = Array.from({ length: 8 }, (_, i) => ({ name: `玩家${i + 1}` }));
    const clients = await openRoom(h, players);
    assert.equal(new Set(clients.map((c) => c.playerId)).size, 8, '8 个独立 playerId');
    assert.equal(new Set(players.map((p) => p.name)).size, 8, '8 名真人昵称互不相同');
    const room = h.server.getRoom(clients[0].roomId!)!;
    const code = room.code;
    await readyAll(h, clients);
    await startToFull(h, clients[0], clients);
    const m1 = clients[0].full!.matchId;
    const seed1 = room.match!.seed;
    // 每个视角的本地 ID 不同且等于各自 playerId；全量 8 席全部真人
    for (const c of clients) {
      assert.equal(c.full!.you.playerId, c.playerId);
      assert.equal(c.full!.seats.length, 8);
      assert.equal(c.full!.seats.every((s) => s.isHuman && !s.isAI), true);
      assert.match(c.full!.layout.version, /^bh-mapgen-\d+$/);
      assert.equal(typeof c.full!.layout.mapVersion, 'number');
      assert.equal(c.full!.layout.mapSeed, c.full!.layout.seed);
      assert.equal(Object.keys(c.full!.layout.blockThemes ?? {}).length, 16);
      assert.equal(c.full!.layout.entities.filter((e) => e.kind === 'gold').length, 3);
    }
    // 不同玩家输入不同方向
    for (let i = 0; i < 8; i++) {
      const c = clients[i];
      c.send({
        type: 'input',
        roomId: code,
        matchId: m1,
        seq: 1,
        moveX: i % 2 === 0 ? 1 : -1,
        moveZ: i < 4 ? 0 : 0.5,
      });
    }
    await flush(6);
    await advanceDrained(h, 24, 12);
    assert.equal(room.acks[clients[0].playerId!], 1);
    assert.equal(room.match!.tick, 23);

    // 对局中一名玩家刷新重连（旧连接被替换）
    const oldC = clients[3];
    const newC = await h.connect();
    const fp = newC.waitFor((m) => m.type === 'full');
    newC.send({ type: 'reconnect', roomId: code, matchId: m1, playerId: oldC.playerId!, reconnectToken: oldC.token! });
    await flush(4);
    await advanceDrained(h, 1, 1);
    const fullC = (await fp) as FullSnapshot;
    await flush();
    assert.equal(fullC.you.playerId, oldC.playerId);
    assert.equal(fullC.you.spectator, false);
    assert.equal(room.humans.length, 8);
    await oldC.waitClose(2000);
    assert.equal(oldC.closed, true);
    clients[3] = newC;

    // 推进到结束
    await advanceDrained(h, 2400 - room.match!.tick - 1, 20);
    for (const c of clients) await c.waitFor((m) => m.type === 'result' && m.matchId === m1, 5000);
    await flush();
    assert.equal(room.phase, 'ended');
    assert.equal(room.match!.tick, LAST_FRAME);
    for (const c of clients) {
      assert.equal(c.viewMismatches, 0, `${c.welcome?.playerId ?? c.playerId} 差量全部匹配`);
      assert.equal(c.view!.tick, LAST_FRAME);
      assert.ok(c.results.length >= 1);
      // 所有客户端收到同一份冻结结算
      assert.equal(JSON.stringify(c.results[0].result), JSON.stringify(clients[0].results[0].result));
      assert.equal(c.view!.result!.ranking.length, 8);
      assert.equal(c.view!.result!.matchId, m1);
    }
    const result1 = clients[0].results[0].result;
    // 同分并列：所有 0 分玩家名次并列（若存在）
    const zero = result1.ranking.filter((r) => r.score === 0);
    if (zero.length > 1) {
      const ranks = new Set(zero.map((r) => r.rank));
      assert.equal(ranks.size, 1);
    }
    const firstRank = result1.ranking[0].rank;
    assert.equal(firstRank, 1);
    assert.ok(result1.winners.length >= 1);
    assert.ok(result1.ranking.every((r) => r.champion === (r.rank === 1)));

    // 重复请求结算：同一份冻结结果（幂等），不产生新帧/新事件
    const gp = newC.waitForNew((m) => m.type === 'result' && m.matchId === m1);
    newC.send({ type: 'getResult', roomId: code, matchId: m1 });
    const again = await gp;
    assert.equal(again.type, 'result');
    assert.equal(JSON.stringify((again as { result: unknown }).result), JSON.stringify(result1));
    const gp2 = newC.waitForNew((m) => m.type === 'result' && m.matchId === m1);
    newC.send({ type: 'getResult', roomId: code, matchId: m1 });
    const again2 = await gp2;
    assert.equal(JSON.stringify(again2), JSON.stringify(again));
    const deltasBefore = newC.deltas.length;
    h.clock.advance(200);
    await flush();
    assert.equal(newC.deltas.length, deltasBefore, '终局后不再产生帧/差量');

    // 再来一局：回原房大厅，保留房间码；全部真人保留、准备清零
    const lp = clients[0].waitForNew((m) => m.type === 'roomState' && m.phase === 'lobby' && m.members.length === 8);
    clients[0].send({ type: 'rematch', roomId: code, matchId: m1 });
    await lp;
    await flush();
    assert.equal(room.code, code);
    assert.equal(room.lastResult?.matchId, m1);
    assert.equal(room.match, null);
    assert.equal(clients[0].roomId, code, '同一连接仍绑定原房间');
    await readyAll(h, clients);
    const fp0 = clients[0].waitFor((m) => m.type === 'full' && m.matchId !== m1);
    clients[0].send({ type: 'start', roomId: code });
    await clients[0].waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    h.clock.advance(COUNTDOWN_MS);
    const full2 = (await fp0) as FullSnapshot;
    for (const c of clients) await c.waitFor((m) => m.type === 'full' && m.matchId === full2.matchId);
    await flush();
    assert.notEqual(full2.matchId, m1, '新对局 ID');
    assert.notEqual(full2.layout.seed, seed1);
    assert.notEqual(room.match!.seed, seed1, '新地图种子');
    assert.equal(full2.lastEventId, 0);
    assert.ok(full2.holes.every((x) => x.score === 0 && x.alive && x.respawnAt === 0));
    assert.ok(full2.pickups.every((p) => p.active));
    assert.ok(full2.entities.every((e) => e.id.startsWith('gold_') || e.id.startsWith('rebuild_') ? !e.active : e.active));
    assert.equal(full2.seats.length, 8);
    // 旧 M1 结算仍可幂等取回
    const old = newC.waitForNew((m) => m.type === 'result' && m.matchId === m1);
    newC.send({ type: 'getResult', roomId: code, matchId: m1 });
    const oldMsg = await old;
    assert.equal(JSON.stringify((oldMsg as { result: unknown }).result), JSON.stringify(result1));
  } finally {
    await h.close();
  }
});

test('输入处理：同帧最高序号、重复序号丢弃、限流与队列有界、幅度归一化、T+5 帧归零；请求全量恢复基线', async () => {
  const h = await createHarness({
    layoutFactory: (seed) =>
      testLayout({
        seed,
        bounds: { minX: -200, maxX: 200, minZ: -200, maxZ: 200 },
        entities: [],
        pickups: [],
        initialSpawns: Array.from({ length: 8 }, (_, i) => ({ id: `start_${i + 1}`, x: -60 + i * 15, z: 0 })),
      }),
  });
  try {
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const match = room.match!;
    const matchId = a.full!.matchId;
    const seatA = match.seats.find((s) => s.playerId === a.playerId)!;
    place(match, seatA.index, 0, 0, { r: 1.0 });
    await advanceDrained(h, 1);
    const connA = [...h.server.connections].find((c) => c.playerId === a.playerId)!;

    // 同一帧多个输入（乱序到达）：采用最高有效序号
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 3, moveX: 1, moveZ: 0 });
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 1, moveX: -1, moveZ: 0 });
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 2, moveX: 0, moveZ: 1 });
    await flush(5);
    await advanceDrained(h, 1);
    assert.equal(room.acks[a.playerId!], 3);
    assert.ok(match.seats[seatA.index].x > 0, '采用 seq 3 的 +x 输入');
    assert.equal(match.seats[seatA.index].z, 0);
    // 重复/更小序号丢弃（不同方向也不生效）
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 2, moveX: 0, moveZ: 1 });
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 3, moveX: 0, moveZ: 1 });
    await flush(5);
    await advanceDrained(h, 1);
    assert.equal(room.acks[a.playerId!], 3);
    assert.equal(match.seats[seatA.index].vz, 0);

    // 幅度归一化：超大输入仍按单位向量限速
    const maxSpeed = 11.2 - 0.38 * 1.05; // 腿速按 MIN_RADIUS=1.05 起算，无 boost
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 4, moveX: 999, moveZ: 0 });
    await flush(5);
    await advanceDrained(h, 1);
    assert.ok(Math.abs(match.seats[seatA.index].vx) <= maxSpeed + 1e-6);
    assert.ok(match.seats[seatA.index].vx > 0);
    // 无限/非数值被忽略（JSON null / string）
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 5, moveX: null, moveZ: 0 } as unknown as Parameters<TestClient['send']>[0]);
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 6, moveX: '1', moveZ: 0 } as unknown as Parameters<TestClient['send']>[0]);
    await flush(5);
    await advanceDrained(h, 1);
    assert.equal(room.acks[a.playerId!], 4, '非法输入不推进序号');
    // 持续无更新：T+4 仍保持速度方向，T+5 方向归零开始减速
    const vxBefore = match.seats[seatA.index].vx;
    await flush(4);
    // 当前采用帧为 F；推进到 F+4 之前不应减速到零
    const adoptedAt = match.tick; // seq4 被采纳的帧已过 1 帧（非法输入帧也过 1 帧）→ 这里用最后采用帧推算
    const lastFrame = seatA.lastInputFrame!;
    assert.ok(lastFrame <= adoptedAt);
    let ttlGuard = 0;
    while (match.tick < lastFrame + 4 && ttlGuard++ < 8) await advanceDrained(h, 1, 1);
    assert.equal(match.tick, lastFrame + 4);
    assert.ok(match.seats[seatA.index].vx >= vxBefore - 1e-9, 'T+4 前仍保持输入');
    await advanceDrained(h, 1, 1); // T+5 帧：方向归零，开始减速
    assert.ok(match.seats[seatA.index].vx < vxBefore, 'T+5 帧移动前方向归零');
    await advanceDrained(h, 15, 4);
    assert.ok(Math.abs(match.seats[seatA.index].vx) < 1e-6, '长时间无更新完全停止');

    // 限流与队列有界：一次洪泛 100 条输入，只接受有限条并保持 pending <= 32
    for (let i = 0; i < 100; i++) {
      a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 10 + i, moveX: 1, moveZ: 0 });
    }
    await flush(12);
    assert.ok(connA.pendingInputs.length <= 32, 'pending inputs 有界');
    await advanceDrained(h, 1, 1);
    const ackAfterFlood = room.acks[a.playerId!];
    assert.ok(ackAfterFlood >= 10 && ackAfterFlood <= 80, `洪泛后只采纳限流允许的输入，ack=${ackAfterFlood}`);
    // 洪泛后恢复：等令牌桶回充后仍可正常输入
    await advanceDrained(h, 10, 2);
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 500, moveX: 0, moveZ: 0 });
    await flush(5);
    await advanceDrained(h, 1, 1);
    assert.equal(room.acks[a.playerId!], 500);

    // 客户端本地漏帧 → BASE_MISMATCH；requestFull 获取当前全量后基线恢复
    const viewBefore = a.view!;
    const savedTick = viewBefore.tick;
    assert.equal(savedTick, match.tick);
    // 故意跳过下一帧差量：直接取服务器下一差量应用到旧视图
    a.send({ type: 'input', roomId: a.roomId!, matchId, seq: 501, moveX: 1, moveZ: 0 });
    await flush(5);
    await advanceDrained(h, 2, 1); // 客户端漏掉中间一帧：旧视图停在 savedTick，最新差量 baseTick=savedTick+1
    const staleView = { ...viewBefore, tick: savedTick };
    const deltaMsg = a.deltas[a.deltas.length - 1];
    assert.equal(deltaMsg.tick, savedTick + 2);
    assert.equal(deltaMsg.baseTick, savedTick + 1);
    const res = applyDelta(staleView, deltaMsg);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, 'BASE_MISMATCH');
    // 服务端全量请求：返回当前 tick，且不会重放历史事件
    const eventsBefore = a.events.length;
    const fp = a.waitForNew((m) => m.type === 'full' && m.tick === match.tick);
    a.send({ type: 'requestFull', roomId: a.roomId!, matchId });
    const fullNow = (await fp) as FullSnapshot;
    await flush();
    assert.equal(fullNow.tick, match.tick);
    assert.equal(fullNow.result, null);
    assert.equal(fullNow.lastEventId, match.nextEventId - 1);
    assert.equal(a.events.length, eventsBefore, 'full 不重放历史事件');
    // 应用新全量后，下一帧差量 baseTick === full.tick 且可正常应用
    const newView = createViewFromFull(fullNow);
    await advanceDrained(h, 1, 1);
    await flush();
    const nextDelta = a.deltas[a.deltas.length - 1];
    assert.equal(nextDelta.baseTick, fullNow.tick);
    const applied = applyDelta(newView, nextDelta);
    assert.equal(applied.ok, true);
  } finally {
    await h.close();
  }
});

test('房间清理：大厅空置即回收；对局全员离线保留重连窗口，全部过期回收；终局全员离线保留 15 秒后回收', async () => {
  const h = await createHarness({ config: { sweepIntervalMs: 100, lobbyIdleTtlMs: 60_000, endedTtlMs: 600_000 } });
  try {
    // 1) 大厅：最后一人离线 → 房间立即回收
    const solo = await h.connect();
    solo.send({ type: 'createRoom', name: '独行者' });
    await solo.waitFor((m) => m.type === 'welcome');
    const soloCode = solo.roomId!;
    await solo.close();
    await waitUntil(() => h.server.getRoom(soloCode) === undefined);
    assert.equal(h.server.rooms.has(soloCode), false);

    // 2) 对局中全员离线：窗口保留，全员 D+300 过期后回收
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const code = room.code;
    await advanceDrained(h, 2);
    await a.close();
    await b.close();
    await waitUntil(() => room.pendingDisconnects.length >= 2);
    await advanceDrained(h, 1); // D
    const D = room.match!.tick;
    await advanceDrained(h, 298, 16); // 到 D+299 帧？从 D 推进 298 → tick=D+298
    assert.equal(room.match!.tick, D + 298);
    assert.equal(h.server.rooms.has(code), true, '重连窗口仍有效时保留房间');
    await advanceDrained(h, 1); // D+299
    assert.equal(h.server.rooms.has(code), true);
    await advanceDrained(h, 1); // D+300：窗口全部过期，帧初接管后回收
    assert.equal(h.server.rooms.has(code), false, '全部重连窗口过期后回收无人房间');

    // 3) 终局全员离线：保留 15 秒后回收
    const [c, d] = await openRoom(h, [{ name: 'C' }, { name: 'D' }]);
    await readyAll(h, [c, d]);
    await startToFull(h, c, [c, d]);
    const room2 = h.server.getRoom(c.roomId!)!;
    const code2 = room2.code;
    await advanceDrained(h, 2400, 20);
    await c.waitFor((m) => m.type === 'result', 5000);
    await flush();
    assert.equal(room2.phase, 'ended');
    await c.close();
    await d.close();
    await waitUntil(() => room2.endedOfflineSinceMs !== null);
    const endedAt = room2.endedOfflineSinceMs!;
    // 推进 14.5 秒（sweep 每 100ms 触发）仍保留
    let sweepGuard = 0;
    while (h.clock.now() < endedAt + 14_500 && sweepGuard++ < 200) h.clock.advance(Math.min(500, endedAt + 14_500 - h.clock.now()));
    await flush();
    assert.equal(h.server.rooms.has(code2), true, '终局后 15 秒内仍可重连查看结算');
    sweepGuard = 0;
    while (h.clock.now() <= endedAt + 15_100 && sweepGuard++ < 200) h.clock.advance(200);
    await flush();
    assert.equal(h.server.rooms.has(code2), false, '15 秒后回收无人终局房间');
  } finally {
    await h.close();
  }
});

test('终局无人回收统一计时：最后在线主动离房/断线启动宽限期，边界回收，重连取消，末成员离开立即删房', async () => {
  const grace = 3_000;
  const h = await createHarness({
    config: { sweepIntervalMs: 100, reconnectGraceMs: grace, endedTtlMs: 600_000, lobbyIdleTtlMs: 60_000 },
  });
  try {
    // 1) 仍有离线真人时，最后在线玩家主动 leave 必须启动无人宽限期，并在边界后回收
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(a.roomId!)!;
    const code = room.code;
    const matchId = a.full!.matchId;
    await advanceDrained(h, 2400, 20);
    await a.waitFor((m) => m.type === 'result' && m.matchId === matchId, 5000);
    await b.waitFor((m) => m.type === 'result' && m.matchId === matchId, 5000);
    await flush();
    assert.equal(room.phase, 'ended');
    assert.equal(room.endedOfflineSinceMs, null);

    await a.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === a.playerId)?.conn === null);
    await flush();
    assert.equal(room.humans.length, 2, '关掉连接的终局玩家仍保留席位与重连凭据');
    assert.equal(room.endedOfflineSinceMs, null, '仍有在线真人时不计无人宽限');

    const leftB = b.waitForNew((m) => m.type === 'left' && m.roomId === code);
    const leaveAt = h.clock.now();
    b.send({ type: 'leave', roomId: code, matchId });
    await leftB;
    await flush();
    assert.equal(b.left, true);
    assert.equal(h.server.getRoom(code), room, '最后在线主动离房后仍有离线真人，房间需保留至宽限期');
    assert.equal(room.humans.length, 1);
    assert.equal(room.humans[0].playerId, a.playerId);
    assert.equal(room.endedOfflineSinceMs, leaveAt, '最后在线主动离房即开启无人计时');
    const offlineAt = room.endedOfflineSinceMs!;

    h.clock.advance(offlineAt + grace - 1 - h.clock.now());
    await flush();
    assert.equal(h.server.getRoom(code), room, '宽限期边界前 1ms 不回收');
    h.clock.advance(1);
    await flush();
    await waitUntil(() => h.server.getRoom(code) === undefined);
    assert.equal(room.deleted, true, '达到配置宽限期即回收无人终局房间');
    assert.equal(h.clock.now(), offlineAt + grace);

    // 2) 关闭连接统一计时 + 重连取消无人计时 + 最后成员完全离开立即删房
    const [c, d] = await openRoom(h, [{ name: 'C' }, { name: 'D' }]);
    await readyAll(h, [c, d]);
    await startToFull(h, c, [c, d]);
    const room2 = h.server.getRoom(c.roomId!)!;
    const code2 = room2.code;
    const matchId2 = c.full!.matchId;
    await advanceDrained(h, 2400, 20);
    await c.waitFor((m) => m.type === 'result' && m.matchId === matchId2, 5000);
    await d.waitFor((m) => m.type === 'result' && m.matchId === matchId2, 5000);
    await flush();
    assert.equal(room2.phase, 'ended');

    await c.close();
    await waitUntil(() => room2.humans.find((m) => m.playerId === c.playerId)?.conn === null);
    assert.equal(room2.endedOfflineSinceMs, null);
    await d.close();
    await waitUntil(() => room2.endedOfflineSinceMs !== null);
    const closedAt = room2.endedOfflineSinceMs!;
    assert.equal(room2.humans.length, 2);
    h.clock.advance(1_000);
    await flush();
    assert.equal(h.server.getRoom(code2), room2, '关掉连接触发的无人计时在宽限内保留房间');

    const c2 = await h.connect();
    const cFull = c2.waitFor((m) => m.type === 'full' && m.matchId === matchId2);
    c2.send({
      type: 'reconnect',
      roomId: code2,
      matchId: matchId2,
      playerId: c.playerId!,
      reconnectToken: c.token!,
    });
    await cFull;
    await flush();
    assert.equal(c2.full?.you.playerId, c.playerId, '重连保持原身份');
    assert.equal(room2.endedOfflineSinceMs, null, '有人重连即取消无人计时');
    h.clock.advance(Math.max(0, closedAt + grace + 200 - h.clock.now()));
    await flush();
    assert.equal(h.server.getRoom(code2), room2, '已取消的原无人计时不应再回收房间');

    const leftC = c2.waitForNew((m) => m.type === 'left' && m.roomId === code2);
    c2.send({ type: 'leave', roomId: code2, matchId: matchId2 });
    await leftC;
    await flush();
    assert.equal(room2.humans.length, 1);
    assert.equal(room2.humans[0].playerId, d.playerId);
    assert.notEqual(room2.endedOfflineSinceMs, null, '再次只剩离线真人时重新开启无人计时');
    const secondOfflineAt = room2.endedOfflineSinceMs!;
    h.clock.advance(1_000);
    await flush();
    assert.equal(h.server.getRoom(code2), room2, '重新计时后宽限期内保留');

    const d2 = await h.connect();
    const dFull = d2.waitFor((m) => m.type === 'full' && m.matchId === matchId2);
    d2.send({
      type: 'reconnect',
      roomId: code2,
      matchId: matchId2,
      playerId: d.playerId!,
      reconnectToken: d.token!,
    });
    await dFull;
    await flush();
    assert.equal(d2.full?.you.playerId, d.playerId);
    assert.equal(room2.endedOfflineSinceMs, null);

    const leftD = d2.waitForNew((m) => m.type === 'left' && m.roomId === code2);
    const beforeLastLeave = h.clock.now();
    d2.send({ type: 'leave', roomId: code2, matchId: matchId2 });
    await leftD;
    await flush();
    await waitUntil(() => h.server.getRoom(code2) === undefined);
    assert.equal(room2.deleted, true, '最后一名成员主动离房应立即删房');
    assert.equal(h.clock.now(), beforeLastLeave, '立即删房不等待宽限期');
    assert.ok(secondOfflineAt + grace > h.clock.now(), '最后成员离开发生在宽限期之前');
    assert.equal(d2.closed, false, '主动离房不改变既有连接关闭协议');
  } finally {
    await h.close();
  }
});

test('慢客户端背压决策（纯函数）：正常发送 / 跳过并待全量 / 断开；输入限流参数边界', () => {
  assert.equal(decideBackpressure(0, 256 * 1024, 2 * 1024 * 1024), 'send');
  assert.equal(decideBackpressure(256 * 1024, 256 * 1024, 2 * 1024 * 1024), 'send');
  assert.equal(decideBackpressure(256 * 1024 + 1, 256 * 1024, 2 * 1024 * 1024), 'skip');
  assert.equal(decideBackpressure(2 * 1024 * 1024, 256 * 1024, 2 * 1024 * 1024), 'skip');
  assert.equal(decideBackpressure(2 * 1024 * 1024 + 1, 256 * 1024, 2 * 1024 * 1024), 'terminate');
});

test('HTTP 同源：/healthz 返回健康信息；同端口提供静态 dist 与 index；/ws 仅接受 WebSocket 升级', async () => {
  const distDir = path.resolve(process.cwd(), '..', 'dist');
  const h = await createHarness({ config: { distDir } });
  try {
    const base = `http://127.0.0.1:${h.port}`;
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    const body = (await health.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.protocolVersion, 1);
    assert.equal(typeof body.rooms, 'number');
    assert.equal(typeof body.connections, 'number');
    assert.equal(JSON.stringify(body).includes('token'), false, 'healthz 不泄露凭据');
    // 静态 index 与 /ws 非升级请求
    const index = await fetch(`${base}/`);
    if (fs.existsSync(path.join(distDir, 'index.html'))) {
      assert.equal(index.status, 200);
      assert.match(index.headers.get('content-type') ?? '', /text\/html/);
      const html = await index.text();
      assert.match(html, /<html/i);
    } else {
      assert.equal(index.status, 404);
    }
    const wsPlain = await fetch(`${base}/ws`);
    assert.equal(wsPlain.status, 426);
    // 非 /ws 升级被拒（404/关闭），不影响 http
    const missing = await fetch(`${base}/definitely-not-exists.json`);
    assert.equal(missing.status, 404);
    // 二进制/坏 JSON 消息不导致服务崩溃
    const c = await h.connect();
    c.ws.send('not-json');
    c.ws.send(Buffer.from([1, 2, 3]));
    const p = c.waitForNew((m) => m.type === 'pong');
    c.send({ type: 'ping', t: 42 });
    const pong = await p;
    assert.equal(pong.type === 'pong' && pong.t, 42);
    // 超长消息触发 maxPayload 关闭连接
    const big = await h.connect();
    const closed = big.waitClose(2000);
    big.ws.send('x'.repeat(9000));
    const code = await closed;
    assert.equal(typeof code, 'number');
  } finally {
    await h.close();
  }
});

test('对局中未知/越权消息幂等安全：非房主/错误阶段/错误房间/旧局 ID 不改变状态', async () => {
  const h = await createHarness();
  try {
    const [a, b] = await openRoom(h, [{ name: 'A' }, { name: 'B' }]);
    const code = a.roomId!;
    await sendExpectError(b, { type: 'setAiFill', roomId: code, enabled: true }, 'NOT_HOST');
    await sendExpectError(b, { type: 'start', roomId: code }, 'NOT_HOST');
    await sendExpectError(b, { type: 'ready', roomId: 'OTHER1', ready: true }, 'ROOM_MISMATCH');
    await sendExpectError(b, { type: 'start', roomId: code }, 'NOT_HOST');
    await readyAll(h, [a, b]);
    await startToFull(h, a, [a, b]);
    const room = h.server.getRoom(code)!;
    const matchId = a.full!.matchId;
    await advanceDrained(h, 2);
    // 对局中大厅操作被拒
    await sendExpectError(a, { type: 'ready', roomId: code, ready: false }, 'BAD_PHASE');
    await sendExpectError(a, { type: 'setAiFill', roomId: code, enabled: true }, 'BAD_PHASE');
    await sendExpectError(a, { type: 'start', roomId: code }, 'BAD_PHASE');
    // 旧/错误 matchId 的输入、requestFull、getResult、rematch 均不生效
    a.send({ type: 'input', roomId: code, matchId: 'm_OLD_9', seq: 1, moveX: 1, moveZ: 0 });
    await flush(4);
    await advanceDrained(h, 1);
    assert.equal(room.acks[a.playerId!], 0);
    assert.equal(a.full!.holes.find((h) => h.id === a.playerId)!.x, room.match!.getHoles().find((h) => h.id === a.playerId)!.x);
    await sendExpectError(a, { type: 'requestFull', roomId: code, matchId: 'm_OLD_9' }, 'STALE_MATCH');
    await sendExpectError(a, { type: 'getResult', roomId: code, matchId: 'm_OLD_9' }, 'STALE_MATCH');
    await sendExpectError(a, { type: 'getResult', roomId: code, matchId }, 'MATCH_NOT_ENDED');
    await sendExpectError(a, { type: 'rematch', roomId: code, matchId: 'm_OLD_9' }, 'STALE_MATCH');
    await sendExpectError(a, { type: 'rematch', roomId: code, matchId }, 'MATCH_IN_PROGRESS');
    await sendExpectError(a, { type: 'leave', roomId: 'OTHER1' }, 'ROOM_MISMATCH');
    await flush(4);
    await advanceDrained(h, 1);
    assert.equal(room.phase, 'playing');
    assert.equal(room.match!.matchId, matchId);
    assert.equal(room.humans.length, 2);
    // 未绑定连接直接发输入/离开/全量请求不生效
    const stray = await h.connect();
    stray.send({ type: 'input', roomId: code, matchId, seq: 1, moveX: 1, moveZ: 0 });
    await sendExpectError(stray, { type: 'leave', roomId: code }, 'NOT_IN_ROOM');
    await sendExpectError(stray, { type: 'requestFull', roomId: code, matchId }, 'NOT_IN_ROOM');
    await flush(4);
    assert.equal(room.acks[a.playerId!], 0);
    assert.equal(stray.full, null);
  } finally {
    await h.close();
  }
});


// ---------------------------------------------------------------------------
// 开局地图准备隔离：注入异常兜底、并发开局/既有房间、取消/重开、工作线程回收
// ---------------------------------------------------------------------------

async function createWorkerHarness(clock = new ManualClock()): Promise<Harness> {
  const server = new GameServer({
    config: defaultTestConfig({ port: 0 }),
    clock,
    random: mulberry32(0x2468ace0),
    randomBytes: deterministicBytes(11),
  });
  const info = await server.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${info.port}/ws`;
  const clients: TestClient[] = [];
  return {
    server,
    clock,
    url,
    port: info.port,
    clients,
    async connect() {
      const c = new TestClient(url);
      clients.push(c);
      await c.opened;
      return c;
    },
    advance(ms: number) {
      clock.advance(ms);
    },
    advanceFrames(n: number) {
      clock.advance(n * 50);
    },
    async close() {
      for (const c of clients) {
        try {
          c.ws.terminate();
        } catch {
          /* ignore */
        }
      }
      await server.close();
    },
  };
}

async function startPollingRoom(
  host: TestClient,
  clients: TestClient[],
): Promise<void> {
  const p = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
  host.send({ type: 'start', roomId: host.roomId! });
  await p;
  await flush();
}

test('开局地图准备失败（注入 layoutFactory 抛错/返回损坏布局）：仅当前房回大厅并报错可重试，进程不退出', async () => {
  let mode: 'throw' | 'bad' | 'ok' = 'throw';
  let calls = 0;
  const h = await createHarness({
    layoutFactory: (seed) => {
      calls += 1;
      if (mode === 'throw') throw new Error('injected mapgen failure');
      if (mode === 'bad') return { seed, version: 'broken' } as never;
      return testLayout({ seed, entities: [], pickups: [], goldSpawns: [] });
    },
  });
  try {
    const [a, b] = await openRoom(h, [{ name: 'H' }, { name: 'P' }]);
    const code = a.roomId!;
    const room = h.server.getRoom(code)!;
    await readyAll(h, [a, b]);

    for (const failing of ['throw', 'bad'] as const) {
      mode = failing;
      const errP = a.waitForNew((m) => m.type === 'error' && m.code === 'START_FAILED');
      const lobbyP = a.waitForNew((m) => m.type === 'roomState' && m.phase === 'lobby');
      await startPollingRoom(a, [a, b]);
      const err = await errP;
      assert.equal(err.type, 'error');
      assert.equal(err.roomId, code);
      await lobbyP;
      await flush();
      assert.equal(room.phase, 'lobby');
      assert.equal(room.match, null);
      assert.equal(room.layoutJob, null);
      assert.equal(room.humans.every((m) => !m.ready), true, '失败回大厅后准备状态清零');
      assert.equal(room.humans.length, 2, '失败不踢出/不删除当前房成员');
      assert.equal(a.full, null);
      assert.equal(b.full, null);
      assert.equal(h.server.rooms.has(code), true);
      // 同一房可重新准备再次开局
      await readyAll(h, [a, b]);
    }
    assert.equal(calls, 2, '每次失败尝试均实际触发布局准备且未缓存损坏结果');

    mode = 'ok';
    await startPollingRoom(a, [a, b]);
    h.clock.advance(COUNTDOWN_MS);
    await a.waitFor((m) => m.type === 'full');
    await b.waitFor((m) => m.type === 'full');
    await flush();
    assert.equal(room.phase, 'playing');
    assert.equal(room.match!.tick, -1);
    assert.equal(a.full!.layout.seed, room.match!.seed);
    assert.equal(a.full!.layout.seed, b.full!.layout.seed);
  } finally {
    await h.close();
  }
});

test('开局失败服务端诊断：仅记录阶段/原因，不包含房间码、昵称、playerId 或重连凭据', async () => {
  const h = await createHarness({
    layoutFactory: () => {
      throw new Error('diagnostic-boom');
    },
  });
  const logs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const [host, guest] = await openRoom(h, [{ name: '秘密玩家甲' }, { name: '秘密玩家乙' }]);
    const code = host.roomId!;
    await readyAll(h, [host, guest]);
    const errP = host.waitForNew((m) => m.type === 'error' && m.code === 'START_FAILED');
    await startPollingRoom(host, [host, guest]);
    await errP;
    await flush();
    const relevant = logs.filter((l) => l.includes('start preparation failed'));
    assert.equal(relevant.length, 1, '每次失败输出一条诊断');
    assert.match(relevant[0], /stage=layout-factory/);
    assert.match(relevant[0], /reason=diagnostic-boom/);
    for (const secret of [code, '秘密玩家甲', '秘密玩家乙', host.playerId!, guest.playerId!, host.token!, guest.token!]) {
      assert.equal(relevant[0].includes(secret), false, `诊断日志不得包含用户/房间信息: ${secret}`);
    }
  } finally {
    console.error = originalError;
    await h.close();
  }
});

test('生产默认工作线程开局：等待准备不阻塞既有对局；并发多房独立开局且实际 seed 与布局一致；首帧仍为 50ms', async () => {
  const h = await createWorkerHarness();
  try {
    // 房间 A 先进入对局
    const [a1, a2] = await openRoom(h, [{ name: 'A1' }, { name: 'A2' }]);
    await readyAll(h, [a1, a2]);
    await startPollingRoom(a1, [a1, a2]);
    // 倒计时到点即（同步推进手动时钟）先等待工作线程结果，不阻塞事件循环/其他房间
    h.clock.advance(COUNTDOWN_MS);
    await a1.waitFor((m) => m.type === 'full', 6000);
    await a2.waitFor((m) => m.type === 'full', 6000);
    await flush();
    const roomA = h.server.getRoom(a1.roomId!)!;
    assert.equal(roomA.phase, 'playing');
    assert.equal(roomA.match!.tick, -1);
    assert.equal(a1.full!.tick, -1);
    assert.equal(a1.full!.layout.seed, roomA.match!.seed, '全量布局 seed 与对局实际 seed 一致');
    assert.equal(a1.full!.layout.mapSeed, roomA.match!.seed);
    assert.equal(a1.full!.layout.initialSpawns.length, 8);
    assert.equal(a1.viewMismatches, 0);
    // 首帧语义：倒计时结束帧不提前推进，50ms 后处理帧 0
    h.clock.advance(49);
    await flush();
    assert.equal(roomA.match!.tick, -1);
    h.clock.advance(1);
    await flush();
    assert.equal(roomA.match!.tick, 0);

    // 同时开启 B/C 两个房间：A 的帧调度/差量继续正常
    const [b1, b2] = await openRoom(h, [{ name: 'B1' }, { name: 'B2' }]);
    const [c1, c2] = await openRoom(h, [{ name: 'C1' }, { name: 'C2' }]);
    await readyAll(h, [b1, b2]);
    await readyAll(h, [c1, c2]);
    await startPollingRoom(b1, [b1, b2]);
    await startPollingRoom(c1, [c1, c2]);
    // B/C 正在工作线程生成时，A 正常推进若干帧并收到差量
    await advanceDrained(h, 6, 2);
    const roomB = h.server.getRoom(b1.roomId!)!;
    const roomC = h.server.getRoom(c1.roomId!)!;
    assert.equal(roomA.match!.tick, 6, '并发准备期间已有房间帧不阻塞');
    assert.ok(a1.deltas.some((d) => d.tick === 6));
    // B/C 倒计时到点后等各自工作线程就绪，互不串局
    h.clock.advance(3000);
    await b1.waitFor((m) => m.type === 'full', 6000);
    await b2.waitFor((m) => m.type === 'full', 6000);
    await c1.waitFor((m) => m.type === 'full', 6000);
    await c2.waitFor((m) => m.type === 'full', 6000);
    await flush();
    assert.equal(roomB.phase, 'playing');
    assert.equal(roomC.phase, 'playing');
    assert.equal(b1.full!.layout.seed, roomB.match!.seed);
    assert.equal(b2.full!.layout.seed, roomB.match!.seed);
    assert.equal(c1.full!.layout.seed, roomC.match!.seed);
    assert.equal(c2.full!.layout.seed, roomC.match!.seed);
    assert.notEqual(roomB.match!.matchId, roomC.match!.matchId);
    assert.notEqual(roomA.match!.matchId, roomB.match!.matchId);
    assert.notEqual(roomA.match!.matchId, roomC.match!.matchId);
    // A 仍可继续推进且与 B/C 的帧数独立
    const aTickBefore = roomA.match!.tick;
    await advanceDrained(h, 3, 3);
    assert.equal(roomA.match!.tick, aTickBefore + 3);
    assert.equal(a1.viewMismatches, 0);
  } finally {
    await h.close();
  }
});

test('倒计时取消/离房/重开后过时准备结果不串局；新一局使用新 seed/matchId 且正常收 full', async () => {
  const h = await createWorkerHarness();
  try {
    const [host, guest] = await openRoom(h, [{ name: 'Host' }, { name: 'Guest' }]);
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;
    await readyAll(h, [host, guest]);
    await startPollingRoom(host, [host, guest]);
    assert.equal(room.phase, 'countdown');
    assert.notEqual(room.layoutJob, null);
    const oldSeed = room.layoutJob!.seed;

    // 倒计时中一名玩家离开：取消准备、回到大厅（不因随后旧 worker 结果开局）
    const lobbyP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'lobby' && m.members.length === 1);
    guest.send({ type: 'leave', roomId: code });
    await lobbyP;
    await flush();
    assert.equal(room.phase, 'lobby');
    assert.equal(room.match, null);
    assert.equal(room.layoutJob, null);
    assert.equal(room.humans.length, 1);
    assert.equal(room.humans[0].ready, false);
    // 等待足够真实时间让旧工作线程可能完成；旧回调必须被忽略
    await new Promise((resolve) => setTimeout(resolve, 250));
    await flush();
    assert.equal(room.phase, 'lobby', '过时的旧准备结果不能开局');
    assert.equal(room.match, null);
    assert.equal(host.full, null);

    // 新玩家加入后重开：即使倒计时到点时旧任务已结束，新任务也生成新局且不串旧 seed/id
    const guest2 = await h.connect();
    guest2.send({ type: 'joinRoom', code, name: 'Guest2' });
    await guest2.waitFor((m) => m.type === 'welcome');
    await flush();
    await readyAll(h, [host, guest2]);
    const cdP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cdP;
    await flush();
    assert.notEqual(room.layoutJob, null);
    const newSeed = room.layoutJob!.seed;
    assert.notEqual(newSeed, oldSeed, '重开使用新的实际 seed');
    h.clock.advance(COUNTDOWN_MS);
    await host.waitFor((m) => m.type === 'full', 6000);
    await guest2.waitFor((m) => m.type === 'full', 6000);
    await flush();
    assert.equal(room.phase, 'playing');
    assert.equal(room.match!.tick, -1);
    assert.equal(room.match!.seed, newSeed);
    assert.equal(host.full!.layout.seed, newSeed);
    assert.equal(guest2.full!.layout.seed, newSeed);
    assert.equal(host.full!.you.playerId, host.playerId);
    assert.equal(guest2.full!.you.playerId, guest2.playerId);
    assert.equal(host.viewMismatches, 0);
    assert.equal(guest2.viewMismatches, 0);
  } finally {
    await h.close();
  }
});

test('工作线程准备池：取消排队/运行中任务与关闭回收，过时结果不回调；线程异常只回调失败', async () => {
  const pool = new LayoutPrepPool({ maxWorkers: 1 });
  try {
    let staleReady = 0;
    let staleFailed = 0;
    const cancelledHandle = pool.submit(11, {
      onReady: () => {
        staleReady += 1;
      },
      onFailed: () => {
        staleFailed += 1;
      },
    });
    cancelledHandle.cancel();
    let okCount = 0;
    let failCount = 0;
    pool.submit(23, {
      onReady: () => {
        okCount += 1;
      },
      onFailed: () => {
        failCount += 1;
      },
    });
    await waitUntil(() => okCount === 1, 6000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(staleReady, 0, '已取消任务的迟到结果不得回调');
    assert.equal(staleFailed, 0);
    assert.equal(okCount, 1);
    assert.equal(failCount, 0);
    assert.equal(pool.activeCount, 0);
    assert.equal(pool.pendingCount, 0);
  } finally {
    await pool.close();
  }

  // 排队中取消：只运行第一个任务，取消的第二个不占用线程也不回调
  const queuedPool = new LayoutPrepPool({ maxWorkers: 1 });
  try {
    let ready = 0;
    let failed = 0;
    queuedPool.submit(37, {
      onReady: () => {
        ready += 1;
      },
      onFailed: () => {
        failed += 1;
      },
    });
    const q = queuedPool.submit(53, {
      onReady: () => {
        ready += 1;
      },
      onFailed: () => {
        failed += 1;
      },
    });
    q.cancel();
    await waitUntil(() => ready === 1, 6000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(ready, 1);
    assert.equal(failed, 0);
    assert.equal(queuedPool.pendingCount, 0);
  } finally {
    await queuedPool.close();
  }

  // 运行中直接关闭：取消所有任务并回收线程，迟到结果不回调
  const closingPool = new LayoutPrepPool({ maxWorkers: 1 });
  let lateCallbacks = 0;
  closingPool.submit(89, {
    onReady: () => {
      lateCallbacks += 1;
    },
    onFailed: () => {
      lateCallbacks += 1;
    },
  });
  await closingPool.close();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(lateCallbacks, 0, '关闭时未完成任务不得再回调');
  assert.equal(closingPool.activeCount, 0);
  assert.equal(closingPool.pendingCount, 0);

  // 工作线程加载/运行失败：回调 onFailed，不抛出到主进程，且池可继续 close
  const badPool = new LayoutPrepPool({ workerUrl: new URL('file:///definitely-not-a-real-layout-worker.mjs') });
  let reason = '';
  badPool.submit(71, {
    onReady: () => undefined,
    onFailed: (r) => {
      reason = r;
    },
  });
  try {
    await waitUntil(() => reason.length > 0, 4000);
    assert.match(reason, /worker/i);
    assert.equal(badPool.activeCount, 0);
  } finally {
    await badPool.close();
  }
});


interface FrameEncodings {
  deltaTexts: string[];
  fullTexts: string[];
  deltaByteLengths: number;
  fullByteLengths: number;
}

/** 仅统计服务端显式编码（忽略 ws 发送帧时内部调用的 Buffer.byteLength），同步推进一帧并即时还原全局钩子。 */
function captureFrameEncodings(advance: () => void, connections: ClientConnection[] = []): FrameEncodings {
  const originalStringify = JSON.stringify;
  const originalByteLength = Buffer.byteLength;
  const deltaTexts: string[] = [];
  const fullTexts: string[] = [];
  const deltaSeen = new Set<string>();
  let deltaByteLengths = 0;
  let fullByteLengths = 0;
  let insideWsSend = 0;
  const sendRestores: Array<() => void> = [];

  for (const conn of connections) {
    const hadOwnSend = Object.prototype.hasOwnProperty.call(conn.ws, 'send');
    const originalSend = conn.ws.send;
    const wrappedSend = function (this: unknown, ...args: unknown[]): unknown {
      insideWsSend += 1;
      try {
        return (originalSend as unknown as (...a: unknown[]) => unknown).apply(this, args);
      } finally {
        insideWsSend -= 1;
      }
    };
    Object.defineProperty(conn.ws, 'send', { configurable: true, writable: true, value: wrappedSend });
    sendRestores.push(() => {
      if (hadOwnSend) {
        Object.defineProperty(conn.ws, 'send', { configurable: true, writable: true, value: originalSend });
      } else {
        delete (conn.ws as unknown as { send?: unknown }).send;
      }
    });
  }

  const stringifyOriginal = originalStringify as unknown as (value: unknown, ...args: unknown[]) => string | undefined;
  const byteLengthOriginal = originalByteLength as unknown as (value: unknown, ...args: unknown[]) => number;
  JSON.stringify = function (value: unknown, ...args: unknown[]): string | undefined {
    const text = stringifyOriginal(value, ...args);
    if (typeof text === 'string' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const type = (value as { type?: unknown }).type;
      if (type === 'delta') {
        deltaTexts.push(text);
        deltaSeen.add(text);
      } else if (type === 'full') {
        fullTexts.push(text);
      }
    }
    return text;
  } as unknown as typeof JSON.stringify;
  Buffer.byteLength = function (value: unknown, ...args: unknown[]): number {
    if (insideWsSend === 0 && typeof value === 'string') {
      if (deltaSeen.has(value)) deltaByteLengths += 1;
      else if (fullTexts.includes(value)) fullByteLengths += 1;
    }
    return byteLengthOriginal(value, ...args);
  } as unknown as typeof Buffer.byteLength;

  try {
    advance();
  } finally {
    JSON.stringify = originalStringify;
    Buffer.byteLength = originalByteLength;
    for (const restore of sendRestores) restore();
  }
  return { deltaTexts, fullTexts, deltaByteLengths, fullByteLengths };
}

test('8 人满房公共 delta 每帧仅序列化并计字节一次、帧内复用，各连接内容与统计独立一致', async () => {
  const h = await createHarness();
  try {
    const clients = await openRoom(h, Array.from({ length: 8 }, (_, i) => ({ name: `满房${i + 1}` })));
    await readyAll(h, clients);
    await startToFull(h, clients[0], clients);
    const room = h.server.getRoom(clients[0].roomId!)!;
    await advanceDrained(h, 2, 2);
    const conns = clients.map((c) => [...h.server.connections].find((conn) => conn.playerId === c.playerId)!);
    assert.equal(conns.length, 8);
    assert.equal(conns.every((c) => c.ws.readyState === 1 && !c.closed), true);

    for (let frame = 0; frame < 3; frame++) {
      const before = conns.map((c) => ({ bytes: c.bytesSent, messages: c.messagesSent }));
      const expectedTick = room.match!.tick + 1;
      const enc = captureFrameEncodings(() => h.clock.advance(50), conns);
      await flush();
      assert.equal(room.match!.tick, expectedTick);
      assert.equal(enc.deltaTexts.length, 1, `第 ${frame + 1} 帧公共 delta 只 JSON.stringify 一次`);
      assert.equal(enc.deltaByteLengths, 1, `第 ${frame + 1} 帧公共 delta 只 Buffer.byteLength 一次`);
      assert.equal(enc.fullTexts.length, 0);
      const text = enc.deltaTexts[0];
      const bytes = Buffer.byteLength(text);
      for (let i = 0; i < clients.length; i++) {
        const client = clients[i];
        const conn = conns[i];
        assert.equal(conn.messagesSent, before[i].messages + 1, `连接 ${i} 消息数加一`);
        assert.equal(conn.bytesSent, before[i].bytes + bytes, `连接 ${i} 字节数按同一文本累加`);
        const last = client.deltas[client.deltas.length - 1];
        assert.equal(last.tick, expectedTick, `连接 ${i} 收到本帧 delta`);
        assert.equal(JSON.stringify(last), text, `连接 ${i} 收到完全相同的 delta 文本`);
        assert.equal(client.viewMismatches, 0, `连接 ${i} 视图连续`);
      }
    }
  } finally {
    await h.close();
  }
});

test('逐连接 delta 路径独立：重连/背压跳过/待全量/发送异常不共用全量，统计准确且仅在确需差量时编码一次', async () => {
  const h = await createHarness({ config: { backpressureSoftBytes: 1024, backpressureHardBytes: 4096 } });
  try {
    const [a, b, c, d] = await openRoom(h, [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }]);
    await readyAll(h, [a, b, c, d]);
    await startToFull(h, a, [a, b, c, d]);
    const room = h.server.getRoom(a.roomId!)!;
    const matchId = a.full!.matchId;
    await advanceDrained(h, 2, 2);
    const connA = [...h.server.connections].find((x) => x.playerId === a.playerId)!;
    const connB = [...h.server.connections].find((x) => x.playerId === b.playerId)!;
    const connC = [...h.server.connections].find((x) => x.playerId === c.playerId)!;
    const connOldD = [...h.server.connections].find((x) => x.playerId === d.playerId)!;

    let aBuffered = 0;
    let bBuffered = 0;
    let cBuffered = 0;
    let d2Buffered = 0;
    Object.defineProperty(connA.ws, 'bufferedAmount', { configurable: true, get: () => aBuffered });
    Object.defineProperty(connB.ws, 'bufferedAmount', { configurable: true, get: () => bBuffered });
    Object.defineProperty(connC.ws, 'bufferedAmount', { configurable: true, get: () => cBuffered });

    const snapshot = (list: ClientConnection[]) => list.map((conn) => ({ bytes: conn.bytesSent, messages: conn.messagesSent }));
    const assertStats = (
      label: string,
      list: ClientConnection[],
      before: Array<{ bytes: number; messages: number }>,
      increments: Array<number | null>,
    ) => {
      for (let i = 0; i < list.length; i++) {
        const inc = increments[i];
        if (inc === null) {
          assert.equal(list[i].messagesSent, before[i].messages, `${label} 连接 ${i} 不发送、消息数不变`);
          assert.equal(list[i].bytesSent, before[i].bytes, `${label} 连接 ${i} 不发送、字节数不变`);
        } else {
          assert.equal(list[i].messagesSent, before[i].messages + 1, `${label} 连接 ${i} 消息数加一`);
          assert.equal(list[i].bytesSent, before[i].bytes + inc, `${label} 连接 ${i} 字节数按实际负载累加`);
        }
      }
    };

    // 帧 R：D 重连接管收到个人 full；B 背压跳过；A/C 收到同一公共 delta
    const d2 = await h.connect();
    d2.send({ type: 'reconnect', roomId: room.code, matchId, playerId: d.playerId!, reconnectToken: d.token! });
    await waitUntil(() => room.frameControls.some((ctrl) => ctrl.kind === 'reconnect'));
    const connD2 = [...h.server.connections].find(
      (x) => x !== connA && x !== connB && x !== connC && x !== connOldD,
    )!;
    Object.defineProperty(connD2.ws, 'bufferedAmount', { configurable: true, get: () => d2Buffered });
    bBuffered = 1025;
    const tickR = room.match!.tick + 1;
    const listR = [connA, connB, connC, connD2];
    const beforeR = snapshot(listR);
    const bDeltasBeforeR = b.deltas.length;
    const encR = captureFrameEncodings(() => h.clock.advance(50), listR);
    await flush();
    assert.equal(room.match!.tick, tickR);
    assert.equal(room.humans.find((m) => m.playerId === d.playerId)!.conn, connD2, '重连接管新连接');
    await d.waitClose(2000);
    assert.equal(encR.deltaTexts.length, 1, '重连帧仅编码一次公共 delta');
    assert.equal(encR.deltaByteLengths, 1, '重连帧仅计算一次公共 delta 字节数');
    assert.equal(encR.fullTexts.length, 1, '重连 full 单独编码、不缓存复用');
    assert.equal(encR.fullByteLengths, 1);
    const deltaR = encR.deltaTexts[0];
    const deltaRBytes = Buffer.byteLength(deltaR);
    assert.equal(d2.full!.tick, tickR);
    assert.equal(d2.full!.you.playerId, d.playerId);
    assert.equal(JSON.stringify(d2.full), encR.fullTexts[0], '重连连接收到自己的 full');
    assert.equal(d2.deltas.length, 0, '重连帧不向被接管连接发公共 delta');
    assert.equal(a.deltas[a.deltas.length - 1].tick, tickR);
    assert.equal(c.deltas[c.deltas.length - 1].tick, tickR);
    assert.equal(JSON.stringify(a.deltas[a.deltas.length - 1]), deltaR);
    assert.equal(JSON.stringify(c.deltas[c.deltas.length - 1]), deltaR);
    assert.equal(b.deltas.length, bDeltasBeforeR, '背压连接跳过本帧 delta');
    assert.equal(connB.needsFull, true, '背压跳过仅标记该连接待全量');
    assert.equal(connA.needsFull || connC.needsFull || connD2.needsFull, false);
    assertStats('帧R', listR, beforeR, [deltaRBytes, null, deltaRBytes, Buffer.byteLength(encR.fullTexts[0])]);

    // 帧 S：B 恢复但仍待全量 → 仅 B 收个人 full；其余正常收同一公共 delta
    bBuffered = 0;
    const tickS = room.match!.tick + 1;
    const beforeS = snapshot(listR);
    const bDeltasBeforeS = b.deltas.length;
    const d2DeltasBeforeS = d2.deltas.length;
    const encS = captureFrameEncodings(() => h.clock.advance(50), listR);
    await flush();
    assert.equal(room.match!.tick, tickS);
    assert.equal(encS.deltaTexts.length, 1, '待全量帧其余连接仍只编码一次公共 delta');
    assert.equal(encS.deltaByteLengths, 1);
    assert.equal(encS.fullTexts.length, 1, '待全量 full 单独编码');
    assert.equal(encS.fullByteLengths, 1);
    const deltaS = encS.deltaTexts[0];
    const deltaSBytes = Buffer.byteLength(deltaS);
    assert.equal(b.full!.tick, tickS);
    assert.equal(b.full!.you.playerId, b.playerId);
    assert.equal(JSON.stringify(b.full), encS.fullTexts[0], 'B 收到自己的个人 full');
    assert.equal(b.deltas.length, bDeltasBeforeS, '待全量帧不给 B 发 delta');
    assert.equal(connB.needsFull, false, '补发 full 后清除待全量');
    assert.equal(d2.deltas.length, d2DeltasBeforeS + 1);
    assert.equal(d2.deltas[d2.deltas.length - 1].baseTick, tickR, '重连后首帧 delta 基于其 full tick');
    assert.equal(d2.deltas[d2.deltas.length - 1].tick, tickS);
    assert.equal(d2.viewMismatches, 0);
    assert.equal(JSON.stringify(a.deltas[a.deltas.length - 1]), deltaS);
    assert.equal(JSON.stringify(c.deltas[c.deltas.length - 1]), deltaS);
    assert.equal(JSON.stringify(d2.deltas[d2.deltas.length - 1]), deltaS);
    assertStats('帧S', listR, beforeS, [
      deltaSBytes,
      Buffer.byteLength(encS.fullTexts[0]),
      deltaSBytes,
      deltaSBytes,
    ]);

    // 帧 T：全部恢复，全连接收到同一 delta（每帧仍只编码一次）
    const tickT = room.match!.tick + 1;
    const beforeT = snapshot(listR);
    const encT = captureFrameEncodings(() => h.clock.advance(50), listR);
    await flush();
    assert.equal(room.match!.tick, tickT);
    assert.equal(encT.deltaTexts.length, 1);
    assert.equal(encT.deltaByteLengths, 1);
    assert.equal(encT.fullTexts.length, 0);
    const deltaT = encT.deltaTexts[0];
    const deltaTBytes = Buffer.byteLength(deltaT);
    assert.equal(b.deltas[b.deltas.length - 1].tick, tickT);
    assert.equal(b.deltas[b.deltas.length - 1].baseTick, b.full!.tick, 'B 补发 full 后基线衔接');
    assert.equal(d2.deltas[d2.deltas.length - 1].tick, tickT);
    for (const client of [a, b, c, d2]) {
      assert.equal(JSON.stringify(client.deltas[client.deltas.length - 1]), deltaT);
      assert.equal(client.viewMismatches, 0);
    }
    assertStats('帧T', listR, beforeT, [deltaTBytes, deltaTBytes, deltaTBytes, deltaTBytes]);

    // 帧 X：A 的 ws.send 抛异常 → 已缓存文本仍供后续连接复用，A 不计统计，其余正常
    const originalSendA = connA.ws.send;
    Object.defineProperty(connA.ws, 'send', {
      configurable: true,
      writable: true,
      value: () => {
        throw new Error('injected send failure');
      },
    });
    const tickX = room.match!.tick + 1;
    const beforeX = snapshot(listR);
    const aDeltasBeforeX = a.deltas.length;
    let encX: FrameEncodings;
    try {
      encX = captureFrameEncodings(() => h.clock.advance(50), listR);
    } finally {
      Object.defineProperty(connA.ws, 'send', { configurable: true, writable: true, value: originalSendA });
    }
    await flush();
    assert.equal(room.match!.tick, tickX);
    assert.equal(encX.deltaTexts.length, 1, '首连接发送抛异常也不重复编码公共 delta');
    assert.equal(encX.deltaByteLengths, 1);
    assert.equal(encX.fullTexts.length, 0);
    const deltaX = encX.deltaTexts[0];
    const deltaXBytes = Buffer.byteLength(deltaX);
    assert.equal(a.deltas.length, aDeltasBeforeX, '发送抛异常的连接不收到该帧');
    for (const client of [b, c, d2]) {
      assert.equal(client.deltas[client.deltas.length - 1].tick, tickX);
      assert.equal(JSON.stringify(client.deltas[client.deltas.length - 1]), deltaX);
    }
    assertStats('帧X', listR, beforeX, [null, deltaXBytes, deltaXBytes, deltaXBytes]);

    // 帧 U：全部连接背压跳过 → 本帧无任何公共 delta 发送，JSON.stringify/Buffer.byteLength 均不调用
    aBuffered = 1025;
    bBuffered = 1025;
    cBuffered = 1025;
    d2Buffered = 1025;
    const tickU = room.match!.tick + 1;
    const beforeU = snapshot(listR);
    const deltaCountsBeforeU = [a, b, c, d2].map((client) => client.deltas.length);
    const encU = captureFrameEncodings(() => h.clock.advance(50), listR);
    await flush();
    assert.equal(room.match!.tick, tickU);
    assert.equal(encU.deltaTexts.length, 0, '无连接确需公共 delta 时不序列化');
    assert.equal(encU.deltaByteLengths, 0, '无连接确需公共 delta 时不计算字节数');
    assert.equal(encU.fullTexts.length, 0);
    assert.equal([a, b, c, d2].every((client, i) => client.deltas.length === deltaCountsBeforeU[i]), true);
    assert.equal(listR.every((conn) => conn.needsFull), true, '各背压连接独立标记待全量');
    assertStats('帧U', listR, beforeU, [null, null, null, null]);

    // 帧 V：全部待全量 → 每连接单独发送自己的 full，无公共 delta 编码（full 不缓存）
    aBuffered = 0;
    bBuffered = 0;
    cBuffered = 0;
    d2Buffered = 0;
    const tickV = room.match!.tick + 1;
    const beforeV = snapshot(listR);
    const encV = captureFrameEncodings(() => h.clock.advance(50), listR);
    await flush();
    assert.equal(room.match!.tick, tickV);
    assert.equal(encV.deltaTexts.length, 0, '全部补发 full 的帧不编码公共 delta');
    assert.equal(encV.deltaByteLengths, 0);
    assert.equal(encV.fullTexts.length, 4, '四个连接各自序列化个人 full');
    assert.equal(encV.fullByteLengths, 4);
    assert.equal(new Set(encV.fullTexts).size, 4, '个人 full 不可共用文本');
    assert.equal(listR.every((conn) => !conn.needsFull), true);
    const fullClients = [a, b, c, d2];
    const fullIncrements = fullClients.map((client, i) => {
      const text = JSON.stringify(client.full);
      assert.equal(client.full!.tick, tickV);
      assert.equal(client.full!.you.playerId, client.playerId, `连接 ${i} full 绑定自己的身份`);
      assert.notEqual(encV.fullTexts.indexOf(text), -1, `连接 ${i} 收到本帧自己的 full 文本`);
      return Buffer.byteLength(text);
    });
    assertStats('帧V', listR, beforeV, fullIncrements);

    // 帧 W：全部补齐后恢复公共 delta，每帧一次编码且各连接基线衔接
    const tickW = room.match!.tick + 1;
    const beforeW = snapshot(listR);
    const encW = captureFrameEncodings(() => h.clock.advance(50), listR);
    await flush();
    assert.equal(room.match!.tick, tickW);
    assert.equal(encW.deltaTexts.length, 1);
    assert.equal(encW.deltaByteLengths, 1);
    assert.equal(encW.fullTexts.length, 0);
    const deltaW = encW.deltaTexts[0];
    const deltaWBytes = Buffer.byteLength(deltaW);
    for (const client of fullClients) {
      const last = client.deltas[client.deltas.length - 1];
      assert.equal(last.tick, tickW);
      assert.equal(last.baseTick, tickV, '全量补发后首帧 delta 基线为该 full tick');
      assert.equal(JSON.stringify(last), deltaW);
      assert.equal(client.viewMismatches, 0);
    }
    assertStats('帧W', listR, beforeW, [deltaWBytes, deltaWBytes, deltaWBytes, deltaWBytes]);
  } finally {
    await h.close();
  }
});
