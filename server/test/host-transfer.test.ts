// 大厅主动转让房主的真实 WebSocket 回归：
// 转让仅换 hostId 并保留房间/邀请/席位/准备/颜色/AI 设置/凭据；
// 越权、非法/离线/外房/AI 目标、未绑定与过期连接拒绝；非大厅阶段拒绝；
// 转让后重连不夺权、新旧房主保留窗口按当前身份计算、超时自动转交；
// 混合客户端掉线不夺走离线保留的新房主；转让后断线恢复开局与再来一局保持房主。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOBBY_RECONNECT_CAPABILITY,
  type ClientMessage,
  type FullSnapshot,
  type ServerMessage,
} from '../../shared/protocol';
import { advanceDrained, createHarness, flush, waitUntil, type Harness, type TestClient } from './helpers';

type Caps = string[] | undefined;

async function connectWithCaps(h: Harness, caps: Caps): Promise<TestClient> {
  const c = await h.connect();
  const originalSend = c.send.bind(c);
  c.send = ((msg: Parameters<TestClient['send']>[0]) => {
    if ((msg.type === 'createRoom' || msg.type === 'joinRoom') && caps) {
      originalSend({ ...msg, capabilities: caps } as Parameters<TestClient['send']>[0]);
      return;
    }
    originalSend(msg);
  }) as TestClient['send'];
  return c;
}

async function createRoom(
  h: Harness,
  name: string,
  color?: string,
  caps: Caps = [LOBBY_RECONNECT_CAPABILITY],
): Promise<TestClient> {
  const c = await connectWithCaps(h, caps);
  c.send({ type: 'createRoom', name, ...(color ? { color } : {}) });
  await c.waitFor((m) => m.type === 'welcome');
  await c.waitFor((m) => m.type === 'roomState' && m.phase === 'lobby');
  return c;
}

async function joinRoom(
  h: Harness,
  code: string,
  name: string,
  color?: string,
  caps: Caps = [LOBBY_RECONNECT_CAPABILITY],
): Promise<TestClient> {
  const c = await connectWithCaps(h, caps);
  c.send({ type: 'joinRoom', code, name, ...(color ? { color } : {}) });
  await c.waitFor((m) => m.type === 'welcome');
  await c.waitFor(
    (m) => m.type === 'roomState' && m.roomId === code && m.members.some((x) => x.playerId === c.playerId),
  );
  return c;
}

async function reconnectLobby(h: Harness, target: TestClient): Promise<TestClient> {
  const c = await h.connect();
  c.send({
    type: 'reconnect',
    roomId: target.roomId!,
    playerId: target.playerId!,
    reconnectToken: target.token!,
  });
  return c;
}

async function sendExpectError(
  client: TestClient,
  msg: ClientMessage,
  code: string,
): Promise<Extract<ServerMessage, { type: 'error' }>> {
  const p = client.waitForNew((m) => m.type === 'error' && m.code === code);
  client.send(msg);
  const m = await p;
  assert.equal(m.type, 'error');
  return m as Extract<ServerMessage, { type: 'error' }>;
}

async function sendExpectTransferError(
  client: TestClient,
  msg: ClientMessage,
  code: string,
): Promise<Extract<ServerMessage, { type: 'error' }>> {
  const m = await sendExpectError(client, msg, code);
  assert.equal(m.requestType, 'transferHost', '转让房主异常必须带 requestType=transferHost');
  return m;
}

async function readyAll(clients: TestClient[]): Promise<void> {
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  for (const c of clients) {
    await c.waitFor((m) => m.type === 'roomState' && m.members.every((x) => !x.online || x.ready));
  }
  await flush();
}

async function transferAndWait(
  clients: TestClient[],
  actor: TestClient,
  targetId: string,
  memberCount: number,
): Promise<Array<Extract<ServerMessage, { type: 'roomState' }>>> {
  const waits = clients.map((c) =>
    c.waitForNew((m) => m.type === 'roomState' && m.hostId === targetId && m.members.length === memberCount),
  );
  actor.send({ type: 'transferHost', roomId: actor.roomId!, targetPlayerId: targetId });
  const states = (await Promise.all(waits)) as Array<Extract<ServerMessage, { type: 'roomState' }>>;
  for (const state of states) {
    assert.equal(state.type, 'roomState');
    assert.equal(state.hostId, targetId);
  }
  await flush();
  return states;
}

function memberFingerprint(state: Extract<ServerMessage, { type: 'roomState' }>): string {
  return JSON.stringify(
    state.members
      .map((m) => ({
        playerId: m.playerId,
        name: m.name,
        color: m.color,
        isAI: m.isAI,
        seat: m.seat,
        online: m.online ?? true,
      }))
      .sort((a, b) => a.playerId.localeCompare(b.playerId)),
  );
}

test('大厅主动转让房主：仅换 hostId，保留房间码/席位/准备/颜色/AI 设置/凭据；旧主失权、新主可操作并可转回', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, '房主甲', 'grape');
    const code = host.roomId!;
    const b = await joinRoom(h, code, '好友乙', 'pink');
    const c = await joinRoom(h, code, '好友丙', 'sun');
    await flush();
    const room = h.server.getRoom(code)!;
    const hostId = host.playerId!;
    const bId = b.playerId!;
    const cId = c.playerId!;

    const aiOnWaiters = [host, b, c].map((x) =>
      x.waitForNew((m) => m.type === 'roomState' && m.hostId === hostId && m.aiFill === true),
    );
    host.send({ type: 'setAiFill', roomId: code, enabled: true });
    await Promise.all(aiOnWaiters);
    await flush();
    assert.equal(room.aiFill, true);

    await readyAll([host, b, c]);
    const before = host.roomState!;
    assert.equal(before.members.length, 3);
    assert.ok(before.members.every((m) => m.ready));
    const fingerprintBefore = memberFingerprint(before);
    const tokensBefore = new Map(room.humans.map((x) => [x.playerId, x.reconnectToken]));

    // A -> B：所有在线成员收到广播，只改变 hostId。
    const toB = await transferAndWait([host, b, c], host, bId, 3);
    for (const st of toB) {
      assert.equal(st.hostId, bId);
      assert.equal(st.roomId, code, '房间码不变');
      assert.equal(st.aiFill, true, 'AI 补位设置不变');
      assert.equal(st.members.length, 3, '席位数量不变');
      assert.equal(memberFingerprint(st), fingerprintBefore, '昵称/颜色/席位不变');
      assert.ok(st.members.every((m) => m.ready), '准备状态不变');
      assert.equal(st.members.find((m) => m.playerId === bId)!.isHost, true);
      assert.equal(st.members.find((m) => m.playerId === hostId)!.isHost, false);
    }
    assert.equal(room.hostId, bId);
    assert.equal(room.humans.length, 3);
    for (const member of room.humans) {
      assert.equal(member.reconnectToken, tokensBefore.get(member.playerId), '重连凭据不变');
      assert.ok(member.conn && !member.conn.closed, '所有成员连接仍在线绑定');
    }

    // 旧房主无权开局、修改 AI 补位或再次转让；连接不丢、席位不变。
    await sendExpectError(host, { type: 'start', roomId: code }, 'NOT_HOST');
    await sendExpectError(host, { type: 'setAiFill', roomId: code, enabled: false }, 'NOT_HOST');
    await sendExpectTransferError(host, { type: 'transferHost', roomId: code, targetPlayerId: cId }, 'NOT_HOST');
    await flush();
    assert.equal(host.closed, false, '旧房主连接未断开');
    assert.ok(room.humans.find((x) => x.playerId === hostId)!.conn !== null, '旧房主仍绑定原席位');
    assert.equal(room.hostId, bId);
    assert.equal(room.humans.length, 3);
    assert.equal(room.aiFill, true, '被拒修改不改变 AI 设置');
    assert.ok(room.humans.every((x) => x.ready), '被拒操作不改变准备状态');

    // 新房主可修改 AI 设置（值变化重置准备），随后重新准备。
    const aiOffWaiters = [host, b, c].map((x) =>
      x.waitForNew((m) => m.type === 'roomState' && m.hostId === bId && m.aiFill === false),
    );
    b.send({ type: 'setAiFill', roomId: code, enabled: false });
    await Promise.all(aiOffWaiters);
    await flush();
    assert.equal(room.aiFill, false);
    await readyAll([host, b, c]);
    assert.ok(host.roomState!.members.every((m) => m.ready));

    // B -> C -> A（转回）：每次只换 hostId，准备状态保持。
    const toC = await transferAndWait([host, b, c], b, cId, 3);
    for (const st of toC) {
      assert.equal(st.hostId, cId);
      assert.ok(st.members.every((m) => m.ready), '转让保留准备状态');
      assert.equal(st.aiFill, false);
    }
    await sendExpectTransferError(b, { type: 'transferHost', roomId: code, targetPlayerId: hostId }, 'NOT_HOST');
    const backToHost = await transferAndWait([host, b, c], c, hostId, 3);
    for (const st of backToHost) {
      assert.equal(st.hostId, hostId);
      assert.ok(st.members.every((m) => m.ready), '转回保留准备状态');
      assert.equal(memberFingerprint(st), fingerprintBefore, '转回后成员信息不变');
    }
    assert.equal(room.hostId, hostId);

    // 转回后原房主重获操作权，可正常开局。
    const cd = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cd;
    await flush();
    assert.equal(room.phase, 'countdown');
    assert.equal(room.hostId, hostId);
  } finally {
    await h.close();
  }
});

test('大厅转让越权与非法目标：非房主/自身/AI/外房/离线保留席/未绑定连接均被拒且不丢连接不改席位', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, 'A', 'grape');
    const code = host.roomId!;
    const b = await joinRoom(h, code, 'B', 'pink');
    const otherHost = await createRoom(h, '外房', 'sun');
    const otherCode = otherHost.roomId!;
    await flush();
    const room = h.server.getRoom(code)!;
    const otherRoom = h.server.getRoom(otherCode)!;
    const hostId = host.playerId!;
    const bId = b.playerId!;
    const otherId = otherHost.playerId!;

    const checkUnchanged = (allOnline = true): void => {
      assert.equal(room.hostId, hostId);
      assert.equal(room.humans.length, 2);
      assert.ok(room.humans.find((x) => x.playerId === hostId)!.conn, '房主原连接保持绑定');
      assert.equal(host.closed, false);
      if (allOnline) {
        assert.ok(room.humans.every((x) => x.conn && !x.conn.closed), '原连接保持绑定');
        assert.equal(b.closed, false);
      } else {
        assert.equal(room.humans.find((x) => x.playerId === bId)!.conn, null, '被拒操作不丢离线席位');
      }
      assert.equal(otherRoom.hostId, otherId, '外房不受影响');
      assert.equal(otherRoom.humans.length, 1);
    };

    // 非房主转让被拒。
    await sendExpectTransferError(b, { type: 'transferHost', roomId: code, targetPlayerId: hostId }, 'NOT_HOST');
    checkUnchanged();

    // 目标为自身、AI、外房成员、不存在 ID、非字符串。
    await sendExpectTransferError(host, { type: 'transferHost', roomId: code, targetPlayerId: hostId }, 'BAD_MESSAGE');
    await sendExpectTransferError(host, { type: 'transferHost', roomId: code, targetPlayerId: 'ai_1_1' }, 'BAD_MESSAGE');
    await sendExpectTransferError(host, { type: 'transferHost', roomId: code, targetPlayerId: otherId }, 'BAD_MESSAGE');
    await sendExpectTransferError(host, { type: 'transferHost', roomId: code, targetPlayerId: 'p_missing' }, 'BAD_MESSAGE');
    await sendExpectTransferError(
      host,
      { type: 'transferHost', roomId: code, targetPlayerId: 42 } as unknown as ClientMessage,
      'BAD_MESSAGE',
    );
    await sendExpectTransferError(host, { type: 'transferHost', roomId: otherCode, targetPlayerId: bId }, 'ROOM_MISMATCH');
    checkUnchanged();

    // 离线保留席目标被拒（不离席、不删连接、不改变房主）。
    await b.close();
    await waitUntil(() => room.humans.find((x) => x.playerId === bId)?.conn === null);
    await flush();
    assert.equal(room.humans.length, 2, '离线保留席仍在');
    const offlineTargetErr = await sendExpectTransferError(
      host,
      { type: 'transferHost', roomId: code, targetPlayerId: bId },
      'BAD_MESSAGE',
    );
    assert.equal(offlineTargetErr.roomId, code);
    checkUnchanged(false);
    assert.equal(room.humans.find((x) => x.playerId === bId)!.conn, null);
    const offlineState = host.roomState!;
    assert.equal(offlineState.members.find((x) => x.playerId === bId)!.online, false);
    assert.equal(offlineState.members.find((x) => x.playerId === bId)!.isHost, false);

    // 未绑定新连接（含过期/错房/自身凭据均未绑定）发送转让返回 NOT_IN_ROOM。
    const stray = await h.connect();
    await sendExpectTransferError(stray, { type: 'transferHost', roomId: code, targetPlayerId: hostId }, 'NOT_IN_ROOM');
    checkUnchanged(false);

    // 重连恢复后该成员仍非房主，不能转让；离线保留席位被恢复且不新增席位。
    const b2 = await reconnectLobby(h, b);
    await b2.waitFor((m) => m.type === 'welcome' && m.playerId === bId);
    await b2.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2 && m.members.every((x) => x.online),
    );
    await sendExpectTransferError(b2, { type: 'transferHost', roomId: code, targetPlayerId: hostId }, 'NOT_HOST');
    assert.equal(room.hostId, hostId);
    assert.equal(room.humans.length, 2);
  } finally {
    await h.close();
  }
});

test('非大厅阶段拒绝转让：倒计时与对局中均返回 BAD_PHASE 且房主/席位/连接不变', async () => {
  const h = await createHarness({ config: { countdownMs: 1000 } });
  try {
    const a = await createRoom(h, 'A', 'grape');
    const code = a.roomId!;
    const b = await joinRoom(h, code, 'B', 'pink');
    await flush();
    const room = h.server.getRoom(code)!;
    const aId = a.playerId!;
    const bId = b.playerId!;

    await readyAll([a, b]);
    const cd = a.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    a.send({ type: 'start', roomId: code });
    await cd;
    await flush();
    assert.equal(room.phase, 'countdown');

    await sendExpectTransferError(a, { type: 'transferHost', roomId: code, targetPlayerId: bId }, 'BAD_PHASE');
    await sendExpectTransferError(b, { type: 'transferHost', roomId: code, targetPlayerId: aId }, 'BAD_PHASE');
    assert.equal(room.hostId, aId);
    assert.equal(room.humans.length, 2);
    assert.ok(room.humans.every((x) => x.conn && !x.conn.closed));

    const fullAP = a.waitForNew((m) => m.type === 'full');
    const fullBP = b.waitForNew((m) => m.type === 'full');
    h.clock.advance(1000);
    await Promise.all([fullAP, fullBP]);
    await flush();
    assert.equal(room.phase, 'playing');

    await sendExpectTransferError(a, { type: 'transferHost', roomId: code, targetPlayerId: bId }, 'BAD_PHASE');
    await sendExpectTransferError(b, { type: 'transferHost', roomId: code, targetPlayerId: aId }, 'BAD_PHASE');
    assert.equal(room.hostId, aId);
    assert.equal(room.humans.length, 2);
    assert.ok(room.humans.every((x) => x.conn && !x.conn.closed));
    assert.equal(a.closed, false);
    assert.equal(b.closed, false);
  } finally {
    await h.close();
  }
});

test('转让后重连与开局：旧主重连不夺回、新主掉线保留并可恢复开局、未绑定/旧连接无效', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 5_000, lobbyReconnectMemberMs: 500, countdownMs: 1000 },
  });
  try {
    const a = await createRoom(h, 'A', 'grape');
    const code = a.roomId!;
    const b = await joinRoom(h, code, 'B', 'pink');
    const c = await joinRoom(h, code, 'C', 'sun');
    await flush();
    const room = h.server.getRoom(code)!;
    const aId = a.playerId!;
    const bId = b.playerId!;
    const cId = c.playerId!;
    const aToken = a.token!;

    await transferAndWait([a, b, c], a, bId, 3);
    assert.equal(room.hostId, bId);

    // 旧房主 A 用原凭据重连（在线替换旧连接）：新连接仍是普通成员，不能夺回房主。
    const a2 = await h.connect();
    a2.send({ type: 'reconnect', roomId: code, playerId: aId, reconnectToken: aToken });
    const welcomeA2 = await a2.waitFor((m) => m.type === 'welcome' && m.playerId === aId);
    assert.equal(welcomeA2.type === 'welcome' && welcomeA2.hostId, bId, 'welcome 返回当前新房主');
    const a2State = await a2.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.every((x) => x.online) && m.members.length === 3,
    );
    assert.equal(a2State.type === 'roomState' && a2State.hostId, bId);
    assert.equal(await a.waitClose(2000), 4001, '被替换的旧连接收到 4001');
    assert.equal(room.hostId, bId, '重连不夺回房主');
    assert.equal(room.humans.length, 3);
    await sendExpectTransferError(a2, { type: 'transferHost', roomId: code, targetPlayerId: cId }, 'NOT_HOST');

    // 新房主 B 掉线：超过普通成员窗口仍按新房主身份保留，其他成员无法越权或夺权。
    await b.close();
    await waitUntil(() => room.humans.find((x) => x.playerId === bId)?.conn === null);
    await flush();
    h.clock.advance(600);
    await flush();
    assert.equal(room.hostId, bId, '新房主掉线后窗口内保留房主');
    assert.equal(room.humans.length, 3);
    const bOfflineState = await a2.waitFor(
      (m) =>
        m.type === 'roomState' &&
        m.members.length === 3 &&
        m.members.find((x) => x.playerId === bId)?.online === false &&
        m.hostId === bId,
    );
    assert.equal(bOfflineState.type, 'roomState');
    await sendExpectError(a2, { type: 'start', roomId: code }, 'NOT_HOST');
    await sendExpectTransferError(a2, { type: 'transferHost', roomId: code, targetPlayerId: cId }, 'NOT_HOST');
    await sendExpectTransferError(c, { type: 'transferHost', roomId: code, targetPlayerId: aId }, 'NOT_HOST');

    // 新房主 B 凭据恢复：仍为房主、不新增席位、凭据不变。
    const b2 = await reconnectLobby(h, b);
    const welcomeB2 = await b2.waitFor((m) => m.type === 'welcome' && m.playerId === bId);
    assert.equal(welcomeB2.type === 'welcome' && welcomeB2.hostId, bId);
    assert.equal(welcomeB2.type === 'welcome' && welcomeB2.reconnectToken, b.token);
    await b2.waitFor(
      (m) => m.type === 'roomState' && m.members.length === 3 && m.members.every((x) => x.online) && m.hostId === bId,
    );
    assert.equal(room.hostId, bId);
    assert.equal(room.humans.length, 3);

    // 恢复后新房主可以正常准备并开局；开局快照携带当前房主身份。
    await readyAll([a2, b2, c]);
    const fullWaits = [a2, b2, c].map((x) => x.waitForNew((m) => m.type === 'full'));
    const cd = b2.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    b2.send({ type: 'start', roomId: code });
    await cd;
    h.clock.advance(1000);
    const fulls = (await Promise.all(fullWaits)) as FullSnapshot[];
    for (const full of fulls) {
      assert.equal(full.type, 'full');
      assert.equal(full.seats.length, 3);
      assert.equal(full.you.hostId, bId, '开局快照房主为新房主');
    }
    await flush();
    assert.equal(room.phase, 'playing');
    assert.equal(room.hostId, bId);
  } finally {
    await h.close();
  }
});

test('转让后保留窗口按当前房主：旧主普通窗口清理、新主保留窗口更长，到期自动转交在线成员', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 5_000, lobbyReconnectMemberMs: 500 },
  });
  try {
    const a = await createRoom(h, 'A', 'grape');
    const code = a.roomId!;
    const b = await joinRoom(h, code, 'B', 'pink');
    const c = await joinRoom(h, code, 'C', 'sun');
    await flush();
    const room = h.server.getRoom(code)!;
    const aId = a.playerId!;
    const bId = b.playerId!;
    const cId = c.playerId!;
    const aToken = a.token!;
    const bToken = b.token!;

    await transferAndWait([a, b, c], a, bId, 3);

    // 原房主 A 掉线后按普通成员窗口清理（500ms），不是新房主的保留窗口。
    await a.close();
    await waitUntil(() => room.humans.find((x) => x.playerId === aId)?.conn === null);
    await flush();
    h.clock.advance(400);
    await flush();
    assert.equal(room.humans.length, 3, '旧主普通窗口未到期仍保留席位');
    assert.equal(room.hostId, bId);
    h.clock.advance(200);
    await waitUntil(() => room.humans.length === 2);
    await flush();
    assert.equal(room.humans.some((x) => x.playerId === aId), false, '旧主按普通成员窗口到期清理');
    assert.equal(room.hostId, bId);
    const staleA = await h.connect();
    await sendExpectError(
      staleA,
      { type: 'reconnect', roomId: code, playerId: aId, reconnectToken: aToken },
      'NOT_RECONNECTABLE',
    );

    // 新房主 B 掉线后按 5000ms 保留房主与席位（超过普通成员窗口仍保留）。
    await b.close();
    await waitUntil(() => room.humans.find((x) => x.playerId === bId)?.conn === null);
    await flush();
    h.clock.advance(4_000);
    await flush();
    assert.equal(room.hostId, bId, '新房主按当前房主身份保留');
    assert.equal(room.humans.length, 2, '新房主席位保留等待重连');
    assert.equal(room.phase, 'lobby');
    await sendExpectTransferError(c, { type: 'transferHost', roomId: code, targetPlayerId: cId }, 'NOT_HOST');

    // 新房主到期：自动转交给剩余在线真人 C，旧新房主凭据失效。
    h.clock.advance(1_100);
    await waitUntil(() => room.hostId === cId && room.humans.length === 1);
    await flush();
    assert.equal(room.humans.length, 1);
    assert.equal(room.humans[0].playerId, cId, '到期自动转交在线成员');
    assert.equal(room.hostId, cId);
    const staleB = await h.connect();
    await sendExpectError(
      staleB,
      { type: 'reconnect', roomId: code, playerId: bId, reconnectToken: bToken },
      'NOT_RECONNECTABLE',
    );

    // 自动接任的新房主可以正常行使房主转让权。
    const d = await joinRoom(h, code, 'D', 'coral');
    await c.waitFor((m) => m.type === 'roomState' && m.roomId === code && m.members.some((x) => x.playerId === d.playerId));
    await transferAndWait([c, d], c, d.playerId!, 2);
    assert.equal(room.hostId, d.playerId);
  } finally {
    await h.close();
  }
});

test('混合客户端：离线保留的新房主不因旧客户端成员掉线被 ensureHost 夺走', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 5_000, lobbyReconnectMemberMs: 500 },
  });
  try {
    const a = await createRoom(h, 'A', 'grape', [LOBBY_RECONNECT_CAPABILITY]);
    const code = a.roomId!;
    const b = await joinRoom(h, code, 'B', 'pink', [LOBBY_RECONNECT_CAPABILITY]);
    const l = await joinRoom(h, code, '旧客', 'sun', []);
    await flush();
    const room = h.server.getRoom(code)!;
    const aId = a.playerId!;
    const bId = b.playerId!;
    const lId = l.playerId!;
    assert.equal(room.humans.find((x) => x.playerId === lId)!.lobbyResume, false, '旧客户端不保留席位');

    await transferAndWait([a, b, l], a, bId, 3);

    // 新房主 B 使用新客户端：掉线保留 3 分钟席位与房主权限。
    await b.close();
    await waitUntil(() => room.humans.find((x) => x.playerId === bId)?.conn === null);
    await flush();
    assert.equal(room.hostId, bId);
    assert.equal(room.humans.length, 3);

    // 旧客户端成员 L 掉线立即释放席位；不得因此将离线保留的新房主转给在线的旧房主 A。
    const stateWait = a.waitForNew(
      (m) =>
        m.type === 'roomState' &&
        m.roomId === code &&
        m.members.length === 2 &&
        !m.members.some((x) => x.playerId === lId),
    );
    await l.close();
    const state = (await stateWait) as Extract<ServerMessage, { type: 'roomState' }>;
    await flush();
    assert.equal(room.hostId, bId, '旧客户端成员掉线不得夺走离线保留的新房主');
    assert.equal(state.hostId, bId);
    assert.equal(room.humans.some((x) => x.playerId === lId), false, '旧客户端席位立即释放');
    const offlineHost = state.members.find((x) => x.playerId === bId)!;
    const oldHost = state.members.find((x) => x.playerId === aId)!;
    assert.equal(offlineHost.online, false);
    assert.equal(offlineHost.isHost, true, '离线新房主仍标记为房主');
    assert.equal(oldHost.isHost, false, '原房主未因他人掉线被抢回房主');
    await sendExpectError(a, { type: 'start', roomId: code }, 'NOT_HOST');
    await sendExpectTransferError(a, { type: 'transferHost', roomId: code, targetPlayerId: aId }, 'NOT_HOST');
    h.clock.advance(1_000);
    await flush();
    assert.equal(room.hostId, bId, '保留窗口内仍为新房主');
  } finally {
    await h.close();
  }
});

test('转让后完整一局再来一局：新房主保持房主并能继续开局，旧主不能抢回', async () => {
  const h = await createHarness({ config: { countdownMs: 500, sweepIntervalMs: 100 } });
  try {
    const a = await createRoom(h, 'A', 'grape');
    const code = a.roomId!;
    const b = await joinRoom(h, code, 'B', 'pink');
    await flush();
    const room = h.server.getRoom(code)!;
    const aId = a.playerId!;
    const bId = b.playerId!;

    await transferAndWait([a, b], a, bId, 2);
    await readyAll([a, b]);
    const fullWaits = [a, b].map((x) => x.waitForNew((m) => m.type === 'full'));
    const cd = b.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    b.send({ type: 'start', roomId: code });
    await cd;
    h.clock.advance(500);
    await Promise.all(fullWaits);
    await flush();
    const matchId = room.match!.matchId;
    assert.equal(room.phase, 'playing');
    assert.equal(room.hostId, bId);

    await advanceDrained(h, 2400, 20);
    for (const c of [a, b]) await c.waitFor((m) => m.type === 'result' && m.matchId === matchId, 5000);
    await flush();
    assert.equal(room.phase, 'ended');
    assert.equal(room.hostId, bId);

    const lobbyWaits = [a, b].map((x) =>
      x.waitForNew((m) => m.type === 'roomState' && m.phase === 'lobby' && m.members.length === 2),
    );
    b.send({ type: 'rematch', roomId: code, matchId });
    const states = (await Promise.all(lobbyWaits)) as Array<Extract<ServerMessage, { type: 'roomState' }>>;
    for (const st of states) {
      assert.equal(st.hostId, bId, '再来一局后新房主保持');
      assert.ok(st.members.every((x) => !x.ready && x.online));
      assert.equal(st.members.find((x) => x.playerId === bId)!.isHost, true);
      assert.equal(st.members.find((x) => x.playerId === aId)!.isHost, false);
    }
    assert.equal(room.match, null);
    assert.equal(room.hostId, bId);
    await sendExpectError(a, { type: 'start', roomId: code }, 'NOT_HOST');

    await readyAll([a, b]);
    const cd2 = b.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    b.send({ type: 'start', roomId: code });
    await cd2;
    await flush();
    assert.equal(room.phase, 'countdown');
    assert.equal(room.hostId, bId);
  } finally {
    await h.close();
  }
});
