// 房间内昵称唯一：归一化查重、并发只放行一人、掉线保留/离开/超时释放、
// 跨房同名允许、AI 补位命名避让，以及凭证重连与开局/再来一局不受影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_ROSTER,
  COUNTDOWN_MS,
  LOBBY_RECONNECT_CAPABILITY,
  type ServerMessage,
} from '../../shared/protocol';
import {
  advanceDrained,
  createHarness,
  flush,
  testLayout,
  waitUntil,
  type Harness,
  type TestClient,
} from './helpers';

type RoomStateMsg = Extract<ServerMessage, { type: 'roomState' }>;
type ErrorMsg = Extract<ServerMessage, { type: 'error' }>;

async function sendWithCaps(
  client: TestClient,
  msg: Parameters<TestClient['send']>[0],
  caps: string[] = [LOBBY_RECONNECT_CAPABILITY],
): Promise<void> {
  client.send({ ...msg, capabilities: caps } as Parameters<TestClient['send']>[0]);
}

async function createRoom(h: Harness, name: string, color?: string): Promise<TestClient> {
  const c = await h.connect();
  await sendWithCaps(c, { type: 'createRoom', name, ...(color ? { color } : {}) });
  const welcome = await c.waitFor((m) => m.type === 'welcome');
  assert.equal(welcome.type, 'welcome');
  await c.waitFor((m) => m.type === 'roomState' && m.roomId === c.roomId && m.phase === 'lobby');
  return c;
}

async function joinRoom(h: Harness, code: string, name: string, color?: string): Promise<TestClient> {
  const c = await h.connect();
  await sendWithCaps(c, { type: 'joinRoom', code, name, ...(color ? { color } : {}) });
  await c.waitFor((m) => m.type === 'welcome');
  await c.waitFor((m) => m.type === 'roomState' && m.roomId === code && m.members.some((m) => m.playerId === c.playerId));
  return c;
}

async function expectJoinError(
  client: TestClient,
  msg: Parameters<TestClient['send']>[0],
  requestId?: string,
): Promise<ErrorMsg> {
  const p = client.waitForNew((m) => m.type === 'error' && m.code === 'NAME_TAKEN');
  client.send(msg);
  const err = (await p) as ErrorMsg;
  assert.equal(err.code, 'NAME_TAKEN');
  assert.equal(err.message, '昵称已被占用，请换一个');
  if (requestId !== undefined) assert.equal(err.requestId, requestId);
  assert.equal(client.welcome, null, '被拒绝的连接不获得席位');
  return err;
}

async function readyAll(clients: TestClient[]): Promise<void> {
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  for (const c of clients) {
    await c.waitFor(
      (m) => m.type === 'roomState' && m.members.every((x) => !x.online || x.ready),
    );
  }
  await flush();
}

test('房间内昵称唯一：首尾空白/大小写/全半角兼容/截断后展示名相同均拒绝，展示名保持原样，跨房允许', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, '  Alice  ', 'grape');
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;
    assert.equal(room.humans.length, 1);
    assert.equal(room.humans[0].name, 'Alice', '服务端展示名保留原大小写与外观，仅清洗首尾空白');

    const variants = ['Alice', 'alice', 'ALICE', ' ａｌｉｃｅ ', 'ＡＬＩＣＥ', '\tAlice\n'];
    for (let i = 0; i < variants.length; i++) {
      const c = await h.connect();
      const reqId = `dup-${i}`;
      const err = await expectJoinError(
        c,
        { type: 'joinRoom', code, name: variants[i], requestId: reqId },
        reqId,
      );
      assert.equal(err.roomId, code);
      assert.equal(err.requestType, 'joinRoom');
      assert.equal(c.closed, false);
      assert.equal(host.closed, false, '拒绝重复昵称不影响房主连接');
      assert.equal(room.humans.length, 1, '拒绝后不产生席位');
    }
    await flush();
    assert.equal(host.closed, false, '房主原有连接仍有效');
    assert.equal(room.hostId, host.playerId, '房主权限不变');
    const st = await host.waitFor((m) => m.type === 'roomState' && m.roomId === code);
    assert.equal(st.type, 'roomState');
    assert.equal((st as RoomStateMsg).members[0].name, 'Alice');

    // 截断后的展示名相同也视为重名。
    const truncHost = await createRoom(h, '1234567890abcdefXYZ');
    const truncState = await truncHost.waitFor(
      (m) => m.type === 'roomState' && m.roomId === truncHost.roomId,
    ) as RoomStateMsg;
    assert.equal(truncState.members[0].name, '1234567890abcdef');
    const truncTry = await h.connect();
    await expectJoinError(truncTry, {
      type: 'joinRoom',
      code: truncHost.roomId!,
      name: '1234567890abcdefQ',
    });

    // 第二个正常成员加入；其昵称同样被占用保护。
    const guest = await joinRoom(h, code, 'Bob', 'sky');
    const twoState = await host.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2,
    ) as RoomStateMsg;
    assert.equal(twoState.members.find((m) => m.playerId === guest.playerId)!.name, 'Bob');
    assert.equal(guest.roomState!.members.find((m) => m.playerId === host.playerId)!.name, 'Alice');
    const dupGuest = await h.connect();
    await expectJoinError(dupGuest, { type: 'joinRoom', code, name: 'ＢＯＢ' });

    // 跨房同名允许。
    const otherHost = await createRoom(h, 'Alice', 'pink');
    assert.notEqual(otherHost.roomId, code);
    const otherState = otherHost.roomState as RoomStateMsg;
    assert.equal(otherState.members[0].name, 'Alice');
    assert.equal(h.server.getRoom(otherHost.roomId!)!.humans.length, 1);
    void guest;
  } finally {
    await h.close();
  }
});

test('同名并发加入只有一个成功，其他返回 NAME_TAKEN，原有房主与胜出者连接均不受影响', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, '房主');
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;
    const contenders = await Promise.all(Array.from({ length: 8 }, () => h.connect()));
    const outcomes = contenders.map((c) => {
      const errP = c.waitForNew((m) => m.type === 'error' && m.code === 'NAME_TAKEN');
      const okP = c.waitForNew((m) => m.type === 'roomState' && m.roomId === code && m.members.length === 2);
      c.send({
        type: 'joinRoom',
        code,
        name: '  Ｃｏｎｃｕｒ  ',
        color: 'mint',
        requestId: 'same',
        capabilities: [LOBBY_RECONNECT_CAPABILITY],
      });
      return Promise.race([
        okP.then((m) => ({ kind: 'ok' as const, m })),
        errP.then((m) => ({ kind: 'err' as const, m })),
      ]);
    });
    const results = await Promise.all(outcomes);
    const winners = results.filter((r) => r.kind === 'ok');
    const losers = results.filter((r) => r.kind === 'err');
    assert.equal(winners.length, 1, '并发同名仅一个成功');
    assert.equal(losers.length, 7);
    for (const loser of losers) {
      const m = loser.m as ErrorMsg;
      assert.equal(m.code, 'NAME_TAKEN');
      assert.equal(m.message, '昵称已被占用，请换一个');
      assert.equal(m.roomId, code);
      assert.equal(m.requestType, 'joinRoom');
      assert.equal(m.requestId, 'same');
    }
    await flush();
    const winnerIndex = results.findIndex((r) => r.kind === 'ok');
    const winner = contenders[winnerIndex];
    assert.equal(winner.welcome?.roomId, code);
    assert.equal(room.humans.length, 2);
    assert.equal(room.humans[0].playerId, host.playerId);
    assert.equal(room.humans[1].playerId, winner.playerId);
    assert.equal(room.humans[1].name, '  Ｃｏｎｃｕｒ  '.trim(), '展示名保留全角外观');
    assert.equal(host.closed, false);
    assert.equal(winner.closed, false);
    for (let i = 0; i < contenders.length; i++) {
      if (i === winnerIndex) continue;
      assert.equal(contenders[i].welcome, null);
      assert.equal(contenders[i].roomState, null);
      assert.equal(room.humans.some((x) => x.playerId !== host.playerId && x.playerId !== winner.playerId), false);
    }
    // 胜出者可正常准备，房主连接与席位未被误清。
    await readyAll([host, winner]);
    const state = await host.waitFor(
      (m) => m.type === 'roomState' && m.members.length === 2 && m.members.every((x) => x.ready),
    ) as RoomStateMsg;
    assert.equal(state.members.find((m) => m.playerId === winner.playerId)!.ready, true);
  } finally {
    await h.close();
  }
});

test('离开立即释放昵称，房主离房也释放；掉线保留席继续占用，超时释放后可重新加入', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 2_000, lobbyReconnectMemberMs: 400 },
  });
  try {
    const host = await createRoom(h, '房主');
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;

    // 成员主动离开 → 昵称立即释放。
    const guest = await joinRoom(h, code, '成员', 'coral');
    guest.send({ type: 'leave', roomId: code });
    await guest.waitFor((m) => m.type === 'left');
    await host.waitFor((m) => m.type === 'roomState' && m.members.length === 1);
    assert.equal(room.humans.length, 1);
    const rejoined = await joinRoom(h, code, '成员', 'sky');
    assert.equal(room.humans.length, 2);
    assert.notEqual(rejoined.playerId, guest.playerId);

    // 掉线保留席仍占用昵称。
    const offlineId = rejoined.playerId!;
    await rejoined.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === offlineId)?.conn === null);
    const blocked = await h.connect();
    await expectJoinError(blocked, { type: 'joinRoom', code, name: '成员' });

    // 超时释放后昵称可再次使用。
    h.clock.advance(450);
    await host.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 1,
    );
    const afterTimeout = await joinRoom(h, code, '成员', 'sun');
    assert.equal(room.humans.length, 2);
    assert.notEqual(afterTimeout.playerId, offlineId);

    // 房主主动离开 → 昵称释放，剩余成员接任房主。
    host.send({ type: 'leave', roomId: code });
    await host.waitFor((m) => m.type === 'left');
    await afterTimeout.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 1 && m.hostId === afterTimeout.playerId,
    );
    const newHost = await joinRoom(h, code, '房主', 'lime');
    assert.equal(room.humans.length, 2);
    assert.equal(newHost.roomState!.members.some((m) => m.name === '房主' && m.playerId === newHost.playerId), true);

    // 掉线保留的房主名同样阻止他人冒用，直到超时释放。
    const secondCode = code;
    const oldHostId = newHost.playerId!;
    await newHost.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === oldHostId)?.conn === null);
    const blockedHostName = await h.connect();
    await expectJoinError(blockedHostName, { type: 'joinRoom', code: secondCode, name: '房主' });
    h.clock.advance(2_100);
    await afterTimeout.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === 1,
    );
    const reuseHostName = await joinRoom(h, secondCode, '房主', 'grape');
    assert.equal(room.humans.length, 2);
    assert.notEqual(reuseHostName.playerId, oldHostId);
  } finally {
    await h.close();
  }
});

test('本人凭证重连不受昵称唯一影响：房主/成员掉线重连保留原昵称席位，他人同名仍被拒', async () => {
  const h = await createHarness({
    config: { sweepIntervalMs: 100, lobbyReconnectHostMs: 5_000, lobbyReconnectMemberMs: 5_000 },
  });
  try {
    const host = await createRoom(h, 'Alpha', 'grape');
    const code = host.roomId!;
    const guest = await joinRoom(h, code, 'Beta', 'sky');
    const room = h.server.getRoom(code)!;
    const hostId = host.playerId!;
    const hostToken = host.token!;
    const hostColor = host.roomState!.members.find((m) => m.playerId === hostId)!.color;
    const guestId = guest.playerId!;
    const guestToken = guest.token!;

    await host.close();
    await guest.close();
    await waitUntil(() => room.humans.every((m) => m.conn === null));
    assert.equal(room.humans.length, 2, '双方掉线后保留席位');

    const attacker = await h.connect();
    await expectJoinError(attacker, { type: 'joinRoom', code, name: ' alpha ' });

    // 房主凭据重连：原昵称/颜色/房主权限不变；成员凭据同样可重连。
    const host2 = await h.connect();
    host2.send({
      type: 'reconnect',
      roomId: code,
      playerId: hostId,
      reconnectToken: hostToken,
    });
    const hostBack = await host2.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.find((x) => x.playerId === hostId)?.online === true,
    ) as RoomStateMsg;
    assert.equal(host2.playerId, hostId);
    assert.equal(host2.roomId, code);
    assert.equal(room.humans.length, 2, '重连不新增席位');
    const hostSelf = hostBack.members.find((m) => m.playerId === hostId)!;
    assert.equal(hostSelf.name, 'Alpha');
    assert.equal(hostSelf.color, hostColor);
    assert.equal(hostSelf.isHost, true);
    assert.equal(room.hostId, hostId);

    const guest2 = await h.connect();
    guest2.send({
      type: 'reconnect',
      roomId: code,
      playerId: guestId,
      reconnectToken: guestToken,
    });
    const guestBack = await guest2.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.find((x) => x.playerId === guestId)?.online === true,
    ) as RoomStateMsg;
    assert.equal(guest2.playerId, guestId);
    assert.equal(guestBack.members.find((m) => m.playerId === guestId)!.name, 'Beta');
    assert.equal(room.humans.length, 2);

    // 重连后仍可正常开局。
    await readyAll([host2, guest2]);
    const cdP = host2.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host2.send({ type: 'start', roomId: code });
    await cdP;
    assert.equal(room.phase, 'countdown');
    const fullP = host2.waitFor((m) => m.type === 'full');
    const guestFullP = guest2.waitFor((m) => m.type === 'full');
    h.clock.advance(COUNTDOWN_MS);
    await fullP;
    await guestFullP;
    await flush();
    assert.equal(room.phase, 'playing');
    assert.deepEqual(
      room.match!.seats.map((s) => s.name).sort(),
      ['Alpha', 'Beta'],
    );
  } finally {
    await h.close();
  }
});

test('AI 补位命名避让真人昵称与彼此，开局/结算/再来一局后人类昵称仍唯一且凭证保留', async () => {
  const h = await createHarness({ layoutFactory: (seed) => testLayout({ seed }) });
  try {
    const host = await createRoom(h, '桃桃', 'pink');
    const code = host.roomId!;
    const guest = await joinRoom(h, code, '薄荷', 'mint');
    const room = h.server.getRoom(code)!;
    const hostId = host.playerId!;
    const guestId = guest.playerId!;
    host.send({ type: 'setAiFill', roomId: code, enabled: true });
    await host.waitFor((m) => m.type === 'roomState' && m.aiFill === true);
    await readyAll([host, guest]);
    const cdP = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown');
    host.send({ type: 'start', roomId: code });
    await cdP;
    const fullP = host.waitFor((m) => m.type === 'full');
    const guestFullP = guest.waitFor((m) => m.type === 'full');
    h.clock.advance(COUNTDOWN_MS);
    const fullMsg = (await fullP) as Extract<ServerMessage, { type: 'full' }>;
    await guestFullP;
    await flush();

    assert.equal(room.match!.seats.length, 8);
    const seats = room.match!.seats;
    const humans = seats.filter((s) => s.isHuman);
    const ais = seats.filter((s) => !s.isHuman);
    assert.equal(humans.length, 2);
    assert.equal(ais.length, 6);
    assert.deepEqual(humans.map((s) => s.name).sort(), ['桃桃', '薄荷']);
    const keys = seats.map((s) => s.name.normalize('NFKC').trim().toLowerCase());
    assert.equal(new Set(keys).size, 8, 'AI 补位不与真人或彼此重名');
    assert.equal(ais.some((s) => s.name === '桃桃' || s.name === '薄荷'), false);
    for (let i = 1; i <= 6; i++) {
      const seat = seats.find((s) => s.playerId === `ai_1_${i}`);
      assert.ok(seat, `存在第 ${i} 个 AI 补位`);
      const expected = AI_ROSTER[(i - 1) % AI_ROSTER.length];
      assert.equal(seat!.ai?.aggression, expected.aggression, `第 ${i} 个 AI aggression 不变`);
      assert.equal(seat!.ai?.caution, expected.caution, `第 ${i} 个 AI caution 不变`);
      assert.equal(seat!.ai?.speed, expected.speed, `第 ${i} 个 AI speed 不变`);
    }
    const fullSeats = (fullMsg as Extract<ServerMessage, { type: 'full' }>).seats;
    assert.equal(fullSeats.filter((s) => !s.isAI).map((s) => s.name).sort().join(','), '桃桃,薄荷');

    // 推进到终局并再来一局：保留原真人席位和昵称，仍阻止新加入者使用同名。
    await advanceDrained(h, 2400, 20);
    await host.waitFor((m) => m.type === 'result', 5000);
    await guest.waitFor((m) => m.type === 'result', 5000);
    await flush();
    assert.equal(room.phase, 'ended');
    const matchId = room.match!.matchId;
    const lobbyP = host.waitForNew(
      (m) => m.type === 'roomState' && m.phase === 'lobby' && m.roomId === code,
    );
    host.send({ type: 'rematch', roomId: code, matchId });
    const lobby = (await lobbyP) as RoomStateMsg;
    await flush();
    assert.equal(room.phase, 'lobby');
    assert.equal(room.humans.length, 2);
    assert.equal(lobby.members.some((m) => m.playerId === hostId && m.name === '桃桃'), true);
    assert.equal(lobby.members.some((m) => m.playerId === guestId && m.name === '薄荷'), true);
    assert.equal(lobby.members.some((m) => m.isAI), false);

    const dup = await h.connect();
    await expectJoinError(dup, { type: 'joinRoom', code, name: '桃桃' });
    const fresh = await joinRoom(h, code, '新玩家', 'coral');
    assert.equal(room.humans.length, 3);
    assert.equal(fresh.roomState!.members.some((m) => m.name === '新玩家'), true);
  } finally {
    await h.close();
  }
});

test('多余空白与无显示字符：连续/全角空格折叠、零宽空格移除后视为重名，正常 ZWJ emoji 保留，空对比键拒绝', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, '  小   明  ');
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;
    assert.equal(room.humans[0].name, '小 明', '连续空白折叠为单个空格并去首尾');

    for (const dup of ['小 明', ' 小  明 ', '小\u3000明', '小\u200b \u200c明']) {
      const c = await h.connect();
      await expectJoinError(c, { type: 'joinRoom', code, name: dup });
    }
    const zwsOnly = await h.connect();
    const p = zwsOnly.waitForNew((m) => m.type === 'error' && m.code === 'INVALID_NAME');
    zwsOnly.send({ type: 'joinRoom', code, name: ' \u200b\u200c\u2060 ', requestId: 'empty-key' });
    const err = (await p) as ErrorMsg;
    assert.equal(err.code, 'INVALID_NAME');
    assert.equal(err.requestId, 'empty-key');

    const plain = await joinRoom(h, code, '小明', 'sky');
    assert.equal(plain.roomState!.members.find((m) => m.playerId === plain.playerId)!.name, '小明');
    const plainDup = await h.connect();
    await expectJoinError(plainDup, { type: 'joinRoom', code, name: ' 小\u200b明 ' });

    // ZWJ 组合 emoji 必须原样保留（不能剥掉 U+200D 或变体选择符）。
    const emoji = '🐻‍❄️';
    const emojiHost = await createRoom(h, emoji);
    const emojiState = await emojiHost.waitFor(
      (m) => m.type === 'roomState' && m.roomId === emojiHost.roomId,
    ) as RoomStateMsg;
    assert.equal(emojiState.members[0].name, emoji);
    assert.equal(emojiState.members[0].name.includes('\u200d'), true);
    const emojiDup = await h.connect();
    await expectJoinError(emojiDup, { type: 'joinRoom', code: emojiHost.roomId!, name: ` ${emoji} ` });
    const bear = await joinRoom(h, emojiHost.roomId!, '🐻', 'mint');
    assert.equal(bear.roomState!.members.some((m) => m.name === '🐻' && m.playerId === bear.playerId), true);
  } finally {
    await h.close();
  }
});

test('不可见字符不能绕过昵称查重：ZWJ/变体选择符/方向控制/游离不可见均剥离，纯隐形名拒绝入房，正常 emoji 与可见名保持区分', async () => {
  const h = await createHarness();
  try {
    const host = await createRoom(h, '小明');
    const code = host.roomId!;
    const room = h.server.getRoom(code)!;

    // 在可见字符之间/首尾夹入 Unicode 默认可忽略字符，查重键均与「小明」一致。
    const invisiblyAltered = [
      '小\u200d明',
      '小\u200c明',
      '小\ufe0f明',
      '小\ufe0e明',
      '小\u{e0100}明',
      '小\u{e0001}明',
      '\u202e小明',
      '小\u202c明',
      '\u2066小\u2069明',
      '小\u2067明',
      '\u200e小明',
      '\u200f小明',
      '\u061c小明',
      '小\u034f明',
      '小\u180b明',
      '小\ufeff明',
      '小\u200b\u2060\u00ad明',
    ];
    for (let i = 0; i < invisiblyAltered.length; i++) {
      const c = await h.connect();
      const reqId = `invisible-dup-${i}`;
      const err = await expectJoinError(
        c,
        { type: 'joinRoom', code, name: invisiblyAltered[i], requestId: reqId },
        reqId,
      );
      assert.equal(err.roomId, code);
      assert.equal(err.requestType, 'joinRoom');
    }
    assert.equal(room.humans.length, 1, '不可见字符变体均未占用新席位');

    // 反向同样成立：带不可见字符的展示名先入房，普通写法也不能重复加入。
    const sneakyHost = await createRoom(h, '光\u200d明');
    const sneakyDup = await h.connect();
    await expectJoinError(sneakyDup, {
      type: 'joinRoom',
      code: sneakyHost.roomId!,
      name: '光明',
    });

    // 原有大小写/全半角/空白规范化仍与不可见字符剥离叠加生效。
    const styledHost = await createRoom(h, '  Ａlice  ');
    const styledDup = await h.connect();
    await expectJoinError(styledDup, {
      type: 'joinRoom',
      code: styledHost.roomId!,
      name: 'a\u200dl\ufe0fi\u202ec\u2060e',
    });

    // 正常可见的不同昵称不会被合并：空格仍可见，emoji ZWJ 组合保留且与基字符不同。
    const spaced = await joinRoom(h, code, '小 明', 'sky');
    assert.equal(spaced.roomState!.members.find((m) => m.playerId === spaced.playerId)!.name, '小 明');
    assert.equal(room.humans.length, 2);
    const spacedDup = await h.connect();
    await expectJoinError(spacedDup, { type: 'joinRoom', code, name: ' 小\u200d 明 ' });
    await spacedDup.close();

    const emoji = '🐻‍❄️';
    const emojiHost = await createRoom(h, emoji);
    const emojiState = await emojiHost.waitFor(
      (m) => m.type === 'roomState' && m.roomId === emojiHost.roomId,
    ) as RoomStateMsg;
    assert.equal(emojiState.members[0].name, emoji, '展示名保留 emoji 的 ZWJ 与变体选择符');
    const emojiDup = await h.connect();
    await expectJoinError(emojiDup, { type: 'joinRoom', code: emojiHost.roomId!, name: ' 🐻\u200d❄\ufe0e ' });
    const bear = await joinRoom(h, emojiHost.roomId!, '🐻', 'mint');
    assert.equal(bear.roomState!.members.find((m) => m.playerId === bear.playerId)!.name, '🐻');

    // 纯隐形昵称（即使由多种默认可忽略字符拼成）不能加入或创建房间。
    const invisibleOnly = ['\u200d', '\ufe0f', '\u202e', '\u2066\u2069', '\u200d\ufe0f\u202e\u2060', '\u061c\u200e\u034f\ufeff\u{e0100}'];
    for (let i = 0; i < invisibleOnly.length; i++) {
      const c = await h.connect();
      const reqId = `invisible-only-${i}`;
      const p = c.waitForNew((m) => m.type === 'error' && m.code === 'INVALID_NAME');
      c.send({ type: 'joinRoom', code, name: invisibleOnly[i], requestId: reqId });
      const err = (await p) as ErrorMsg;
      assert.equal(err.code, 'INVALID_NAME');
      assert.equal(err.message, '请输入昵称');
      assert.equal(err.requestId, reqId);
      assert.equal(c.welcome, null);
    }
    assert.equal(room.humans.length, 2, '纯隐形昵称不与现有成员冲突也不产生席位');

    const createC = await h.connect();
    const createP = createC.waitForNew((m) => m.type === 'error' && m.code === 'INVALID_NAME');
    createC.send({ type: 'createRoom', name: '\u200d\ufe0f\u202e', requestId: 'invisible-create' });
    const createErr = (await createP) as ErrorMsg;
    assert.equal(createErr.message, '请输入昵称');
    assert.equal(createErr.requestType, 'createRoom');
    assert.equal(createC.welcome, null);
  } finally {
    await h.close();
  }
});

test('掉线保留席到期后不等待下一次定时 sweep：加入/重连即时释放占名或拒绝已删房间', async () => {
  const h = await createHarness({
    config: {
      sweepIntervalMs: 60_000,
      lobbyReconnectHostMs: 1_000,
      lobbyReconnectMemberMs: 400,
    },
  });
  try {
    // 成员到期但尚未 sweep：同名新玩家加入时先清理离线席，立刻可用该昵称。
    const host = await createRoom(h, 'H');
    const code = host.roomId!;
    const guest = await joinRoom(h, code, 'G', 'sky');
    const room = h.server.getRoom(code)!;
    const guestId = guest.playerId!;
    const guestToken = guest.token!;
    await guest.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === guestId)?.conn === null);
    h.clock.advance(450); // 超过成员 400ms 保留期，但远未到 60s sweep
    assert.equal(room.humans.length, 2, 'precondition: sweep 尚未执行');

    const staleReconnect = await h.connect();
    staleReconnect.send({
      type: 'reconnect',
      roomId: code,
      playerId: guestId,
      reconnectToken: guestToken,
    });
    const staleErr = (await staleReconnect.waitForNew(
      (m) => m.type === 'error' && m.code === 'NOT_RECONNECTABLE',
    )) as ErrorMsg;
    assert.equal(staleErr.code, 'NOT_RECONNECTABLE');
    assert.equal(room.humans.length, 1, '重连检查前已即时清理过期席');

    const replacement = await joinRoom(h, code, 'G', 'sun');
    assert.equal(room.humans.length, 2);
    assert.notEqual(replacement.playerId, guestId);

    // 仅剩掉线房主且已到期：加入者应看到房间不存在，而不是复活/加入已过期房间。
    const solo = await createRoom(h, 'Solo');
    const soloCode = solo.roomId!;
    const soloRoom = h.server.getRoom(soloCode)!;
    const soloId = solo.playerId!;
    const soloToken = solo.token!;
    await solo.close();
    await waitUntil(() => soloRoom.humans[0]?.conn === null);
    h.clock.advance(1_050); // 超过房主 1000ms 保留期，仍未 sweep
    assert.equal(h.server.getRoom(soloCode), soloRoom);
    const lateJoin = await h.connect();
    const lateErrP = lateJoin.waitForNew((m) => m.type === 'error' && m.code === 'ROOM_NOT_FOUND');
    lateJoin.send({ type: 'joinRoom', code: soloCode, name: 'Solo', requestId: 'late' });
    const lateErr = (await lateErrP) as ErrorMsg;
    assert.equal(lateErr.requestType, 'joinRoom');
    assert.equal(soloRoom.deleted, true, '加入检查时删除了过期空房');
    assert.equal(h.server.getRoom(soloCode), undefined);

    // 同一过期房主凭据重连也应得到房间不存在（房间已删）。
    const lateReconnect = await h.connect();
    lateReconnect.send({
      type: 'reconnect',
      roomId: soloCode,
      playerId: soloId,
      reconnectToken: soloToken,
    });
    const rcErr = (await lateReconnect.waitForNew((m) => m.type === 'error' && m.code === 'ROOM_NOT_FOUND')) as ErrorMsg;
    assert.equal(rcErr.code, 'ROOM_NOT_FOUND');
  } finally {
    await h.close();
  }
});
