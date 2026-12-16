// 开局前（大厅/倒计时）保房与自动恢复的真实 WebSocket 回归：
// 能力协商（旧客户端保持原行为）、房主 3 分钟保留席位与权限、普通成员短时重连、
// 离线成员不拖住开局、倒计时中断、超时转交/删房、非法凭据、主动离房/放弃重连。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_MS,
  LOBBY_RECONNECT_CAPABILITY,
  LOBBY_RECONNECT_HOST_MS,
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

async function createRoom(h: Harness, name: string, color?: string, caps: Caps = [LOBBY_RECONNECT_CAPABILITY]): Promise<TestClient> {
  const c = await connectWithCaps(h, caps ?? []);
  c.send({ type: 'createRoom', name, ...(color ? { color } : {}) });
  await c.waitFor((m) => m.type === 'welcome');
  await c.waitFor((m) => m.type === 'roomState' && m.phase === 'lobby');
  return c;
}

async function joinRoom(h: Harness, code: string, name: string, color?: string, caps: Caps = [LOBBY_RECONNECT_CAPABILITY]): Promise<TestClient> {
  const c = await connectWithCaps(h, caps ?? []);
  c.send({ type: 'joinRoom', code, name, ...(color ? { color } : {}) });
  await c.waitFor((m) => m.type === 'welcome');
  await c.waitFor((m) => m.type === 'roomState' && m.roomId === code && m.members.some((m) => m.playerId === c.playerId));
  return c;
}

async function reconnectLobby(h: Harness, target: TestClient, opts: { playerId?: string; reconnectToken?: string; matchId?: string } = {}): Promise<TestClient> {
  const c = await h.connect();
  c.send({
    type: 'reconnect',
    roomId: target.roomId!,
    ...(opts.matchId !== undefined ? { matchId: opts.matchId } : {}),
    playerId: opts.playerId ?? target.playerId!,
    reconnectToken: opts.reconnectToken ?? target.token!,
  });
  return c;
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

async function readyAll(clients: TestClient[]): Promise<void> {
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  for (const c of clients) {
    await c.waitFor((m) => m.type === 'roomState' && m.members.every((x) => !x.online || x.ready));
  }
  await flush();
}

test('能力协商：旧客户端 welcome 无能力字段且掉线仍立即释放；新客户端回显 lobbyReconnect', async () => {
  const h = await createHarness();
  try {
    const legacyHost = await createRoom(h, '旧房主', undefined, []);
    assert.equal(legacyHost.welcome!.capabilities, undefined, '旧客户端不会收到能力字段');
    const legacyGuest = await joinRoom(h, legacyHost.roomId!, '旧客人', undefined, []);
    await legacyHost.waitFor((m) => m.type === 'roomState' && m.members.length === 2);
    await legacyGuest.close();
    await waitUntil(() => (h.server.getRoom(legacyHost.roomId!)?.humans.length ?? 0) === 1);
    await flush();
    assert.equal(h.server.getRoom(legacyHost.roomId!)!.humans.length, 1, '旧客户端掉线仍立即释放席位');
    await legacyHost.close();
    await waitUntil(() => h.server.getRoom(legacyHost.roomId!) === undefined);
    await flush();

    const modernHost = await createRoom(h, '新房主');
    assert.deepEqual(modernHost.welcome!.capabilities, [LOBBY_RECONNECT_CAPABILITY]);
    const modernGuest = await joinRoom(h, modernHost.roomId!, '新客人');
    assert.deepEqual(modernGuest.welcome!.capabilities, [LOBBY_RECONNECT_CAPABILITY]);
    const roomState = await modernGuest.waitFor(
      (m) => m.type === 'roomState' && m.members.length === 2 && m.members.every((x) => x.online === true),
    );
    assert.equal(roomState.type, 'roomState');
  } finally {
    await h.close();
  }
});

test('房主独自建房断网 3 分钟保房：朋友原链接进入等待，房主重连保留身份/房主并可正常开局', async () => {
  const h = await createHarness({ config: { sweepIntervalMs: 100 } });
  try {
    const host = await createRoom(h, '手机房主', 'grape');
    const code = host.roomId!;
    const hostId = host.playerId!;
    const hostToken = host.token!;
    const hostColor = host.roomState!.members[0].color;
    const room = h.server.getRoom(code)!;
    await host.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === hostId)?.conn === null);
    await flush();
    assert.equal(h.server.getRoom(code), room, '只有房主时断线不删房');
    assert.equal(room.hostId, hostId, '原房主权限保留');
    assert.equal(room.phase, 'lobby');
    assert.equal(room.humans.length, 1);
    assert.equal(room.humans[0].offlineSinceMs !== null, true);

    // 房主离线期间，朋友用原房间码（邀请链接只带房间码）加入等待。
    const friend = await joinRoom(h, code, '朋友', 'pink');
    const fr = (await friend.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2,
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    const offlineHost = fr.members.find((m) => m.playerId === hostId)!;
    const friendSelf = fr.members.find((m) => m.playerId === friend.playerId)!;
    assert.equal(offlineHost.name, '手机房主');
    assert.equal(offlineHost.color, hostColor);
    assert.equal(offlineHost.isHost, true, '离线原房主仍显示房主');
    assert.equal(offlineHost.online, false, '离线状态供 LobbyUI 显示等待重连');
    assert.equal(friendSelf.isHost, false);
    assert.equal(fr.hostId, hostId);
    // 朋友不能夺走房主操作权。
    await sendExpectError(friend, { type: 'start', roomId: code }, 'NOT_HOST');

    // 3 分钟窗口内保留（179 秒仍存在）。
    h.clock.advance(179_000);
    await flush();
    assert.equal(h.server.getRoom(code), room, '179 秒时仍保留房主席位');

    // 房主在窗口内重连：无 matchId，同名同色同 ID，仍是房主且没有重复席位。
    const host2 = await reconnectLobby(h, host);
    const rr = (await host2.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2 && m.members.every((x) => x.online),
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    assert.equal(host2.playerId, hostId);
    assert.equal(room.hostId, hostId, '重连后仍是原房主');
    assert.equal(room.humans.length, 2, '不产生重复席位');
    const hostSelf = rr.members.find((m) => m.playerId === hostId)!;
    assert.equal(hostSelf.name, '手机房主');
    assert.equal(hostSelf.color, hostColor);
    assert.equal(hostSelf.isHost, true);
    assert.equal(rr.members.find((m) => m.playerId === friend.playerId)!.name, '朋友', '重连后好友列表保留');

    // 房主重连后仍可正常准备并开局。
    await readyAll([host2, friend]);
    const cdP = host2.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host2.send({ type: 'start', roomId: code });
    await cdP;
    assert.equal(room.phase, 'countdown');
    const fullP = host2.waitForNew((m) => m.type === 'full');
    const friendFullP = friend.waitForNew((m) => m.type === 'full');
    h.clock.advance(COUNTDOWN_MS);
    const full = (await fullP) as Extract<ServerMessage, { type: 'full' }>;
    await friendFullP;
    await flush();
    assert.equal(room.phase, 'playing');
    assert.equal(full.you.playerId, hostId);
    assert.equal(room.match!.seats.length, 2);
    void hostToken;
  } finally {
    await h.close();
  }
});

test('超时清理：房主保留窗口到期后转交在线最早加入者；仅房主时到期删房；旧凭据失效', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 1_000, lobbyReconnectMemberMs: 400 },
  });
  try {
    const host = await createRoom(h, 'A');
    const code = host.roomId!;
    const guest = await joinRoom(h, code, 'B');
    await flush();
    const room = h.server.getRoom(code)!;
    const hostId = host.playerId!;
    await host.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === hostId)?.conn === null);
    await flush();
    h.clock.advance(900);
    await flush();
    assert.equal(room.hostId, hostId, '未到期不转交');
    assert.equal(h.server.getRoom(code), room);
    h.clock.advance(400);
    await guest.waitFor((m) => m.type === 'roomState' && m.hostId === guest.playerId && m.members.length === 1);
    await flush();
    assert.equal(room.humans.length, 1);
    assert.equal(room.hostId, guest.playerId, '房主超时后转交给最早加入的在线成员');
    // 超时房主旧凭据不能恢复。
    const stale = await h.connect();
    await sendExpectError(stale, {
      type: 'reconnect',
      roomId: code,
      playerId: host.playerId!,
      reconnectToken: host.token!,
    }, 'NOT_RECONNECTABLE');
    void guest;

    // 仅房主：超时后删除空房；再点旧邀请只得到房间不存在。
    const solo = await createRoom(h, 'Solo');
    const soloCode = solo.roomId!;
    const soloRoom = h.server.getRoom(soloCode)!;
    await solo.close();
    await waitUntil(() => soloRoom.humans[0]?.conn === null);
    h.clock.advance(900);
    await flush();
    assert.equal(h.server.getRoom(soloCode), soloRoom, '3 分钟配置窗口内保留');
    h.clock.advance(400);
    await waitUntil(() => h.server.getRoom(soloCode) === undefined);
    assert.equal(soloRoom.deleted, true, '仅房主超时后删除空房');
    const lateFriend = await connectWithCaps(h, [LOBBY_RECONNECT_CAPABILITY]);
    await sendExpectError(lateFriend, { type: 'joinRoom', code: soloCode, name: '晚到的朋友' }, 'ROOM_NOT_FOUND');
  } finally {
    await h.close();
  }
});

test('普通成员短时重连与超时清理：离线成员不拖住开局，过期席位释放且旧凭据失效', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 5_000, lobbyReconnectMemberMs: 500, countdownMs: 1000 },
  });
  try {
    const host = await createRoom(h, 'H');
    const guest = await joinRoom(h, host.roomId!, 'G', 'sun');
    const guest2 = await joinRoom(h, host.roomId!, 'G2', 'coral');
    await flush();
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;
    const guestId = guest.playerId!;
    const guestColor = guest.roomState!.members.find((m) => m.playerId === guestId)!.color;

    // 短时重连：客人掉线，房主看到离线等待重连；窗口内凭据恢复同一席位/颜色。
    guest.send({ type: 'ready', roomId: code, ready: true });
    await host.waitFor((m) => m.type === 'roomState' && m.members.find((x) => x.playerId === guestId)?.ready === true);
    await guest.close();
    const offline = (await host.waitFor(
      (m) => m.type === 'roomState' && m.members.some((x) => x.playerId === guestId && x.online === false),
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    assert.equal(offline.members.find((x) => x.playerId === guestId)!.ready, false, '掉线清除准备状态');
    assert.equal(room.humans.length, 3, '保留短时席位');
    h.clock.advance(200);
    const guestBack = await reconnectLobby(h, guest);
    const backState = (await guestBack.waitFor(
      (m) => m.type === 'roomState' && m.members.length === 3 && m.members.find((x) => x.playerId === guestId)?.online === true,
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    assert.equal(room.humans.length, 3, '重连不新增席位');
    assert.equal(backState.members.find((x) => x.playerId === guestId)!.color, guestColor);
    assert.equal(room.humans.find((x) => x.playerId === guestId)!.ready, false, '重连后需重新准备');
    await guestBack.close();
    await waitUntil(() => room.humans.find((x) => x.playerId === guestId)?.conn === null);

    // 离线成员不拖住开局：房主与 guest2 在线且准备即可开局，离线 guest 席位被释放。
    host.send({ type: 'ready', roomId: code, ready: true });
    guest2.send({ type: 'ready', roomId: code, ready: true });
    await host.waitFor((m) => m.type === 'roomState' && m.members.find((x) => x.playerId === host.playerId)?.ready === true && m.members.find((x) => x.playerId === guest2.playerId)?.ready === true);
    h.clock.advance(700); // guest 超过短时窗口，sweep 移除
    const trimmed = (await host.waitFor(
      (m) => m.type === 'roomState' && m.members.length === 2 && !m.members.some((x) => x.playerId === guestId),
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    assert.equal(trimmed.hostId, host.playerId);
    // 过期旧凭据不能恢复。
    const expired = await h.connect();
    await sendExpectError(expired, {
      type: 'reconnect',
      roomId: code,
      playerId: guest.playerId!,
      reconnectToken: guest.token!,
    }, 'NOT_RECONNECTABLE');
    // 非法凭据（在线成员）报错且不影响在线成员。
    const bad = await h.connect();
    await sendExpectError(bad, {
      type: 'reconnect',
      roomId: code,
      playerId: host.playerId!,
      reconnectToken: 'deadbeef',
    }, 'INVALID_TOKEN');
    assert.equal(room.humans.length, 2);
    const before = host.roomStates.length;
    host.send({ type: 'ready', roomId: code, ready: true });
    await host.waitForNew((m) => m.type === 'roomState' && m.members.length === 2);

    const cdP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cdP;
    assert.equal(room.phase, 'countdown');
    const fp = host.waitFor((m) => m.type === 'full');
    const fp2 = guest2.waitFor((m) => m.type === 'full');
    h.clock.advance(1000);
    await fp;
    await fp2;
    await flush();
    assert.equal(room.match!.seats.length, 2, '离线成员不会占开局席位');
    void before;
  } finally {
    await h.close();
  }
});

test('倒计时中断与新连接替换：掉线回大厅保留席位并清准备；旧连接被 4001 替换且倒计时继续', async () => {
  const h = await createHarness({ config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 5_000, lobbyReconnectMemberMs: 5_000, countdownMs: 1000 } });
  try {
    const host = await createRoom(h, 'H');
    const code = host.roomId!;
    const guest = await joinRoom(h, code, 'G');
    await readyAll([host, guest]);
    const room = h.server.getRoom(code)!;
    const roomStateP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await roomStateP;

    // 倒计时中客人掉线 → 取消倒计时回大厅、清准备、保留客人席位与房主。
    await guest.close();
    const back = (await host.waitFor(
      (m) => m.type === 'roomState' && m.phase === 'lobby' && m.members.length === 2 && m.members.some((x) => x.playerId === guest.playerId && x.online === false),
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    assert.equal(back.members.every((x) => !x.ready), true);
    assert.equal(room.phase, 'lobby');
    assert.equal(room.layoutJob, null);
    assert.equal(room.hostId, host.playerId);
    h.clock.advance(COUNTDOWN_MS);
    await flush();
    assert.equal(room.phase, 'lobby', '取消后的倒计时不会在后台开局');
    assert.equal(room.match, null);

    // 客人恢复仍同席位；再次准备后由房主开局。
    const guest2 = await reconnectLobby(h, guest);
    await guest2.waitFor((m) => m.type === 'roomState' && m.phase === 'lobby' && m.members.find((x) => x.playerId === guest.playerId)?.online === true);
    await readyAll([host, guest2]);
    const cd2 = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cd2;
    assert.equal(room.phase, 'countdown');

    // 倒计时中房主刷新：新连接用同一凭据替换在线旧连接，旧连接收到 4001 replaced，倒计时不取消、不重复席位。
    const hostNew = await reconnectLobby(h, host);
    const rs = (await hostNew.waitFor(
      (m) => m.type === 'roomState' && m.phase === 'countdown' && m.members.length === 2 && m.members.every((x) => x.online),
    )) as Extract<ServerMessage, { type: 'roomState' }>;
    assert.equal(rs.hostId, host.playerId);
    assert.equal(await host.waitClose(3000), 4001);
    assert.equal(room.humans.length, 2, '替换旧连接不产生重复席位');
    assert.equal(room.hostId, host.playerId);
    assert.equal(room.phase, 'countdown', '在线替换不取消倒计时');
    const fullP = hostNew.waitFor((m) => m.type === 'full');
    const guestFullP = guest2.waitFor((m) => m.type === 'full');
    h.clock.advance(1000);
    const full = (await fullP) as Extract<ServerMessage, { type: 'full' }>;
    await guestFullP;
    await flush();
    assert.equal(full.you.playerId, host.playerId);
    assert.equal(room.phase, 'playing');
  } finally {
    await h.close();
  }
});

test('主动离房与放弃重连：立即释放席位/凭据并转交房主；非法凭据离房无效', async () => {
  const h = await createHarness({ config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 60_000, lobbyReconnectMemberMs: 30_000 } });
  try {
    const host = await createRoom(h, 'H');
    const code = host.roomId!;
    const guest = await joinRoom(h, code, 'G');
    await flush();
    const room = h.server.getRoom(code)!;
    const hostId = host.playerId!;
    // 房主主动退出：立即删除自己席位并转交房主，旧凭据失效。
    host.send({ type: 'leave', roomId: code });
    await host.waitForNew((m) => m.type === 'left' && m.roomId === code);
    await guest.waitFor((m) => m.type === 'roomState' && m.hostId === guest.playerId && m.members.length === 1);
    assert.equal(room.hostId, guest.playerId);
    assert.equal(room.humans.length, 1);
    const staleHost = await h.connect();
    await sendExpectError(staleHost, { type: 'reconnect', roomId: code, playerId: host.playerId!, reconnectToken: host.token! }, 'NOT_RECONNECTABLE');

    // 放弃重连（未绑定新连接 + 凭据 leave）：非法 token 无效；正确凭据立即离房并删空房。
    const badLeaver = await h.connect();
    await sendExpectError(badLeaver, { type: 'leave', roomId: code, playerId: guest.playerId!, reconnectToken: 'wrong' }, 'INVALID_TOKEN');
    await flush();
    assert.equal(room.humans.length, 1, '非法凭据不能移除成员');
    const leaver = await h.connect();
    const leftP = leaver.waitFor((m) => m.type === 'left' && m.roomId === code);
    leaver.send({ type: 'leave', roomId: code, playerId: guest.playerId!, reconnectToken: guest.token! });
    await leftP;
    await waitUntil(() => h.server.getRoom(code) === undefined);
    assert.equal(room.deleted, true, '最后成员放弃重连立即删房');

    // 离线房主 + 朋友在线：普通成员主动离开/放弃重连不得夺走离线房主的 3 分钟权限。
    const host2 = await createRoom(h, 'H2');
    const code2 = host2.roomId!;
    const friend = await joinRoom(h, code2, 'F');
    const friend2 = await joinRoom(h, code2, 'F2');
    await flush();
    const room2 = h.server.getRoom(code2)!;
    const host2Id = host2.playerId!;
    await host2.close();
    await waitUntil(() => room2.humans.find((m) => m.playerId === host2Id)?.conn === null);
    await flush();
    assert.equal(room2.hostId, host2Id);
    // 在线普通成员主动 leave：只移除自己，离线房主继续保留房主。
    friend2.send({ type: 'leave', roomId: code2 });
    await friend2.waitForNew((m) => m.type === 'left' && m.roomId === code2);
    await friend.waitFor((m) => m.type === 'roomState' && m.members.length === 2 && !m.members.some((x) => x.playerId === friend2.playerId));
    assert.equal(room2.hostId, host2Id, '普通成员离开不改变离线房主权限');
    assert.equal(room2.humans.some((m) => m.playerId === host2Id), true);
    // 离线房主放弃重连（未绑定凭据 leave）：立即释放房主席位并转交朋友。
    const abandon = await h.connect();
    const abandonLeft = abandon.waitFor((m) => m.type === 'left' && m.roomId === code2);
    abandon.send({ type: 'leave', roomId: code2, playerId: host2Id, reconnectToken: host2.token! });
    await abandonLeft;
    await friend.waitFor((m) => m.type === 'roomState' && m.hostId === friend.playerId && m.members.length === 1);
    assert.equal(room2.humans.length, 1);
    assert.equal(room2.hostId, friend.playerId);
  } finally {
    await h.close();
  }
});

test('非法凭据与跨房旧凭据不能劫持在线成员或新邀请；额外重连不挤掉有效连接', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, 'H');
    const guest = await joinRoom(h, host.roomId!, 'G');
    const other = await createRoom(h, 'Other');
    await flush();
    const room = h.server.getRoom(host.roomId!)!;
    assert.equal(room.humans.length, 2);
    // 用 guest 的 token 冒充 host；用其他房间 token 重连；缺 token → 均被拒且在线连接不受影响。
    await sendExpectError(await reconnectLobby(h, host, { reconnectToken: guest.token! }), {
      type: 'reconnect',
      roomId: room.code,
      playerId: host.playerId!,
      reconnectToken: guest.token!,
    }, 'INVALID_TOKEN');
    await sendExpectError(await reconnectLobby(h, host, { reconnectToken: other.token! }), {
      type: 'reconnect',
      roomId: room.code,
      playerId: host.playerId!,
      reconnectToken: other.token!,
    }, 'INVALID_TOKEN');
    const missing = await h.connect();
    await sendExpectError(missing, { type: 'reconnect', roomId: room.code, playerId: host.playerId! } as unknown as Parameters<TestClient['send']>[0], 'BAD_MESSAGE');
    assert.equal(room.humans.length, 2);
    assert.equal(room.hostId, host.playerId);
    // 原在线连接仍能操作。
    host.send({ type: 'ready', roomId: room.code, ready: true });
    await guest.waitFor((m) => m.type === 'roomState' && m.members.find((x) => x.playerId === host.playerId)?.ready === true);
    // 其他房间的旧凭据不能用来重连当前房间，也不会创建/占用席位。
    const cross = await h.connect();
    await sendExpectError(cross, {
      type: 'reconnect',
      roomId: room.code,
      playerId: other.playerId!,
      reconnectToken: other.token!,
    }, 'NOT_RECONNECTABLE');
    assert.equal(room.humans.length, 2);
  } finally {
    await h.close();
  }
});

test('大厅离线席位被开局清理后：无 matchId 大厅凭据重连 playing/ended 返回终态 NOT_RECONNECTABLE(requestType=reconnect)，有效局中重连与身份校验不受影响', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 60_000, lobbyReconnectMemberMs: 30_000, countdownMs: 1000 },
  });
  try {
    const host = await createRoom(h, '房主');
    const code = host.roomId!;
    const friend = await joinRoom(h, code, '队友');
    const stale = await joinRoom(h, code, '离线客人');
    await flush();
    const room = h.server.getRoom(code)!;
    const staleId = stale.playerId!;
    const staleToken = stale.token!;
    assert.equal(room.humans.length, 3);
    await stale.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === staleId)?.conn === null);
    await flush();
    await readyAll([host, friend]);
    const cdP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cdP;
    const hostFullP = host.waitFor((m) => m.type === 'full');
    const friendFullP = friend.waitFor((m) => m.type === 'full');
    h.clock.advance(1000);
    await hostFullP;
    await friendFullP;
    await flush();
    assert.equal(room.phase, 'playing');
    assert.equal(room.humans.some((m) => m.playerId === staleId), false, '离线大厅席在开局时被清理');
    const matchId = room.match!.matchId;

    // 已开局：持无 matchId 大厅凭据重连 → 明确终态，客户端可立即清凭据停重试。
    const stalePlaying = await h.connect();
    const playingErr = await sendExpectError(
      stalePlaying,
      { type: 'reconnect', roomId: code, playerId: staleId, reconnectToken: staleToken },
      'NOT_RECONNECTABLE',
    );
    assert.equal(playingErr.requestType, 'reconnect');
    assert.match(playingErr.message, /大厅席位已释放.*请重新加入/);
    assert.equal(stalePlaying.welcome, null);
    assert.equal(room.humans.length, 2);

    // 身份校验仍保留：错误 token 即使带 matchId 也返回 INVALID_TOKEN（带 requestType 归因）。
    const bad = await h.connect();
    const badErr = await sendExpectError(
      bad,
      { type: 'reconnect', roomId: code, matchId, playerId: friend.playerId!, reconnectToken: 'deadbeef' },
      'INVALID_TOKEN',
    );
    assert.equal(badErr.requestType, 'reconnect');
    assert.equal(room.humans.length, 2);

    // 有效局中重连（带 matchId）仍可正常接管旧连接并恢复控制。
    const friendNew = await h.connect();
    const gameFullP = friendNew.waitFor((m) => m.type === 'full' && m.matchId === matchId);
    friendNew.send({
      type: 'reconnect',
      roomId: code,
      matchId,
      playerId: friend.playerId!,
      reconnectToken: friend.token!,
    });
    await flush(4);
    await advanceDrained(h, 1);
    const gameFull = (await gameFullP) as Extract<ServerMessage, { type: 'full' }>;
    await flush();
    assert.equal(gameFull.you.playerId, friend.playerId);
    assert.equal(gameFull.you.spectator, false);
    assert.equal(room.match!.seats.find((s) => s.playerId === friend.playerId)!.aiControlled, false);
    await friend.waitClose(2000);

    // 推进到已结束，无 matchId 旧大厅凭据同样返回终态。
    await advanceDrained(h, 2400 - room.match!.tick - 1, 20);
    assert.equal(room.phase, 'ended');
    const staleEnded = await h.connect();
    const endedErr = await sendExpectError(
      staleEnded,
      { type: 'reconnect', roomId: code, playerId: staleId, reconnectToken: staleToken },
      'NOT_RECONNECTABLE',
    );
    assert.equal(endedErr.requestType, 'reconnect');
    assert.match(endedErr.message, /大厅席位已释放.*请重新加入/);
    assert.equal(staleEnded.welcome, null);
    assert.equal(room.humans.length, 2);

    // 有效结算重连（带 matchId）仍恢复终局全量。
    const friendEnded = await h.connect();
    const endedFullP = friendEnded.waitFor((m) => m.type === 'full' && m.matchId === matchId && m.phase === 'ended');
    friendEnded.send({
      type: 'reconnect',
      roomId: code,
      matchId,
      playerId: friend.playerId!,
      reconnectToken: friend.token!,
    });
    const endedFull = (await endedFullP) as Extract<ServerMessage, { type: 'full' }>;
    await flush();
    assert.equal(endedFull.you.playerId, friend.playerId);
    assert.equal(room.humans.length, 2);
  } finally {
    await h.close();
  }
});

test('3 分钟默认配置回归：房主席位在 179 秒保留、超过 180 秒清理', async () => {
  assert.equal(LOBBY_RECONNECT_HOST_MS, 180_000);
  const h = await createHarness({ config: { sweepIntervalMs: 100 } });
  try {
    const host = await createRoom(h, 'LongHost');
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;
    await host.close();
    await waitUntil(() => room.humans[0]?.conn === null);
    // 分段推进避免长循环单次堆积；179 秒仍保留，180.5 秒后清理。
    for (let i = 0; i < 179; i++) h.clock.advance(1_000);
    await flush();
    assert.equal(h.server.getRoom(code), room, '默认 3 分钟窗口内保留');
    h.clock.advance(1_500);
    await waitUntil(() => h.server.getRoom(code) === undefined);
    assert.equal(room.deleted, true);
  } finally {
    await h.close();
  }
});
