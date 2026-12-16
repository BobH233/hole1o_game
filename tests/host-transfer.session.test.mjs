// Host-transfer client/session contract tests (fake socket + manual clock):
// - only current online lobby host can open, only online human teammates are selectable
// - selection does not send; confirm sends exactly one transferHost; duplicate submits blocked
// - server error with requestType transferHost unlocks retry; invalid-target errors clear choice
// - silent/rate-limited request times out without auto-resend and still follows late roomState
// - roster/offline/leave/countdown/permission/disconnect changes clear stale confirmations
// - server roomState is authoritative for host flags, notice, ready state and reconnect grace storage
// Usage: node tests/host-transfer.session.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
});

try {
  const sessionMod = await vite.ssrLoadModule('/client/net/session.ts');
  const { OnlineSession, MemoryCredentialStore } = sessionMod;

  const HOST_GRACE = 180000;
  const MEMBER_GRACE = 30000;

  function member(playerId, name, extra = {}) {
    return {
      playerId,
      name,
      color: 'pink',
      colorA: '#ff3d9a',
      colorB: '#22e3ff',
      colorC: '#ffe04a',
      isHost: playerId === 'p1',
      ready: false,
      seat: null,
      isAI: false,
      aiControlled: false,
      online: true,
      ...extra,
    };
  }

  function roomLobby(overrides = {}) {
    const members = overrides.members ?? [
      member('p1', '小桃', { isHost: true, ready: true }),
      member('p2', '阿澈', { ready: true }),
      member('p3', '掉线队友', { online: false }),
      member('ai_1', '桃桃', { isAI: true, aiControlled: true }),
    ];
    return {
      type: 'roomState',
      protocolVersion: 1,
      roomId: 'K7M2QX',
      phase: 'lobby',
      hostId: 'p1',
      aiFill: false,
      members,
      humanCount: members.filter((m) => !m.isAI && m.online !== false).length,
      aiCount: 1,
      totalSeats: members.length,
      matchId: null,
      ...overrides,
    };
  }

  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
    }
    open() {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    receive(msg) {
      this.onmessage?.({ data: JSON.stringify(msg) });
    }
    serverClose(code = 1006, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: false });
    }
    sentOf(type) {
      return this.sent.filter((m) => m.type === type);
    }
    lastSent(type) {
      return this.sentOf(type).at(-1) ?? null;
    }
  }

  function newHarness() {
    const clock = { now: 1000, wall: 1_700_000_000_000 };
    const sockets = [];
    const store = new MemoryCredentialStore();
    const session = new OnlineSession({
      now: () => clock.now,
      wallNow: () => clock.wall,
      autoTick: false,
      credentialStore: store,
      interpDelayMs: 100,
      transport: {
        url: 'ws://test/ws',
        factory: (url) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          return s;
        },
        heartbeatIntervalMs: 1000000,
        heartbeatTimeoutMs: 1000000,
        connectTimeoutMs: 8000,
      },
    });
    return {
      clock,
      sockets,
      store,
      session,
      get sock() {
        return sockets.at(-1);
      },
      advance(ms) {
        clock.now += ms;
        clock.wall += ms;
      },
      tick() {
        session.tick(clock.now);
      },
    };
  }

  function hostLobby() {
    const h = newHarness();
    h.session.updateProfile({ name: '小桃', colorId: 'pink' });
    h.session.createRoom();
    const sock = h.sock;
    sock.open();
    sock.receive({
      type: 'welcome',
      protocolVersion: 1,
      roomId: 'K7M2QX',
      playerId: 'p1',
      reconnectToken: 'tok-host',
      hostId: 'p1',
      capabilities: ['lobbyReconnect'],
    });
    sock.receive(roomLobby());
    return { ...h, sock };
  }

  function guestLobby(playerId = 'p2', name = '阿澈') {
    const h = newHarness();
    h.session.updateProfile({ name, colorId: 'mint' });
    h.session.joinRoom('K7M2QX');
    const sock = h.sock;
    sock.open();
    sock.receive({
      type: 'welcome',
      protocolVersion: 1,
      roomId: 'K7M2QX',
      playerId,
      reconnectToken: `tok-${playerId}`,
      hostId: 'p1',
      capabilities: ['lobbyReconnect'],
    });
    sock.receive(roomLobby());
    return { ...h, sock };
  }

  const st = (h) => h.session.getViewState();

  console.log('\n[T1] only current online lobby host opens picker; only online human teammates selectable; no send before confirm');
  {
    const h = hostLobby();
    ok(st(h).phase === 'lobby' && st(h).room.hostId === 'p1', 'host starts in lobby', st(h).room);
    ok(st(h).transferHostOpen === false && st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'transfer state starts clean');

    const g = guestLobby();
    g.session.openHostTransfer();
    ok(st(g).transferHostOpen === false, 'non-host cannot open transfer picker');
    g.session.selectHostTransferTarget('p1');
    g.session.confirmHostTransfer();
    ok(g.sock.sentOf('transferHost').length === 0, 'non-host sends no transferHost');

    h.session.openHostTransfer();
    ok(st(h).transferHostOpen && st(h).transferHostTargetId === null, 'host opens picker with no target selected');
    h.session.selectHostTransferTarget('p1');
    ok(st(h).transferHostTargetId === null, 'host cannot select self');
    h.session.selectHostTransferTarget('p3');
    ok(st(h).transferHostTargetId === null, 'offline teammate cannot be selected', st(h).room.members);
    h.session.selectHostTransferTarget('ai_1');
    ok(st(h).transferHostTargetId === null, 'AI seat cannot be selected');
    h.session.selectHostTransferTarget('missing');
    ok(st(h).transferHostTargetId === null, 'unknown player cannot be selected');
    h.session.selectHostTransferTarget('p2');
    ok(st(h).transferHostTargetId === 'p2', 'online human teammate can be selected');
    ok(h.sock.sentOf('transferHost').length === 0, 'selecting a target never sends transferHost before confirmation');

    h.session.cancelHostTransfer();
    ok(!st(h).transferHostOpen && st(h).transferHostTargetId === null && h.sock.sentOf('transferHost').length === 0, 'cancel closes picker without transferring');

    h.session.openHostTransfer();
    h.session.selectHostTransferTarget('p2');
    h.session.confirmHostTransfer();
    const sent = h.sock.sentOf('transferHost');
    ok(sent.length === 1, 'confirm sends exactly one transferHost');
    ok(sent[0].type === 'transferHost' && sent[0].roomId === 'K7M2QX' && sent[0].targetPlayerId === 'p2', 'wire payload matches {type, roomId, targetPlayerId}', sent[0]);
    ok(st(h).transferHostSubmitting === true && st(h).room.hostId === 'p1', 'request is pending and local host is not changed before server broadcast');
    h.session.confirmHostTransfer();
    h.session.selectHostTransferTarget('p2');
    h.session.cancelHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 1 && st(h).transferHostSubmitting === true, 'duplicate confirm/select/cancel are ignored while submitting');
  }

  console.log('\n[T2] failure error(requestType transferHost) unlocks retry; invalid target clears selection');
  {
    const h = hostLobby();
    h.session.openHostTransfer();
    h.session.selectHostTransferTarget('p2');
    h.session.confirmHostTransfer();
    h.sock.receive({ type: 'error', code: 'BUSY', message: '操作太频繁，请稍后再试', roomId: 'K7M2QX', requestType: 'transferHost' });
    ok(st(h).transferHostSubmitting === false && st(h).error === '操作太频繁，请稍后再试', 'transfer error unlocks submitting and shows server text');
    ok(st(h).transferHostOpen && st(h).transferHostTargetId === 'p2', 'retryable failure keeps picker and target selected');
    ok(st(h).room.hostId === 'p1', 'failure leaves host unchanged');
    h.session.confirmHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 2, 'manual retry sends a new request after failure');

    h.sock.receive({ type: 'error', code: 'BAD_MESSAGE', message: '只能转让给同房间在线的其他真人玩家', roomId: 'K7M2QX', requestType: 'transferHost' });
    ok(st(h).transferHostSubmitting === false && st(h).transferHostOpen && st(h).transferHostTargetId === null, 'invalid-target error clears stale confirmation but keeps picker open');
    ok(st(h).error === '只能转让给同房间在线的其他真人玩家', 'invalid-target error text remains visible for retry');
    h.session.confirmHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 2, 'confirm without a valid target sends nothing');

    h.session.selectHostTransferTarget('p2');
    h.session.confirmHostTransfer();
    h.sock.receive({ type: 'error', code: 'NOT_HOST', message: '只有房主可以转让房主', roomId: 'K7M2QX', requestType: 'transferHost' });
    ok(!st(h).transferHostOpen && st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'NOT_HOST closes stale picker and clears choice');
  }

  console.log('\n[T3] silent drop / rate-limited request times out without auto-resend; late roomState remains authoritative');
  {
    const h = hostLobby();
    const g = guestLobby('p2', '阿澈');
    ok(g.store.load().lobbyGraceMs === MEMBER_GRACE, 'guest member starts with short lobby reconnect grace', g.store.load());
    h.session.openHostTransfer();
    h.session.selectHostTransferTarget('p2');
    h.session.confirmHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 1 && st(h).transferHostSubmitting, 'request pending before timeout');
    h.advance(4999);
    h.tick();
    ok(st(h).transferHostSubmitting === true, 'still pending just before timeout');
    h.advance(2);
    h.tick();
    ok(st(h).transferHostSubmitting === false, 'timeout unlocks the picker so it never stays locked');
    ok(st(h).transferHostOpen && st(h).transferHostTargetId === 'p2' && st(h).error === '转让请求超时，请重试', 'timeout keeps choice for manual retry and shows retry message', st(h));
    ok(h.sock.sentOf('transferHost').length === 1, 'timeout never auto-resends transferHost');
    h.advance(10000);
    h.tick();
    ok(h.sock.sentOf('transferHost').length === 1, 'no delayed auto-resend after timeout');

    const membersAfter = [
      member('p1', '小桃', { isHost: false, ready: true }),
      member('p2', '阿澈', { isHost: true, ready: true }),
      member('p3', '掉线队友', { online: false }),
      member('ai_1', '桃桃', { isAI: true, aiControlled: true }),
    ];
    h.sock.receive(roomLobby({ hostId: 'p2', members: membersAfter }));
    ok(st(h).room.hostId === 'p2', 'late server roomState after timeout still changes host authoritatively');
    ok(!st(h).transferHostOpen && st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'transfer picker closes once server confirms transfer');
    const oldSelf = st(h).room.members.find((m) => m.isSelf);
    const newHost = st(h).room.members.find((m) => m.playerId === 'p2');
    ok(oldSelf.isHost === false && oldSelf.ready === true && oldSelf.name === '小桃', 'old host stays in room with ready state preserved and loses host badge', oldSelf);
    ok(newHost.isHost === true && newHost.ready === true && st(h).room.code === 'K7M2QX', 'new host keeps ready state and room code/invite unchanged', newHost);
    ok(st(h).notice === '已将房主转让给 阿澈', 'old host gets concise transfer notice with new host name', st(h).notice);
    ok(h.store.load().lobbyGraceMs === MEMBER_GRACE, 'old host stored lobby reconnect grace switches to member window', h.store.load());
    h.session.openHostTransfer();
    ok(st(h).transferHostOpen === false, 'old host cannot reopen transfer picker after losing host rights');

    g.sock.receive(roomLobby({ hostId: 'p2', members: membersAfter }));
    const gSelf = st(g).room.members.find((m) => m.isSelf);
    ok(gSelf.isHost === true && st(g).room.hostId === 'p2', 'new host sees self as host after broadcast');
    ok(g.store.load().lobbyGraceMs === HOST_GRACE, 'new host stored lobby reconnect grace switches to long host window', g.store.load());
    ok(st(g).notice === '你已成为新房主', 'new host sees concise host-change notice');
    g.session.openHostTransfer();
    ok(st(g).transferHostOpen === true, 'new host can open transfer picker');
    g.session.selectHostTransferTarget('p1');
    g.session.confirmHostTransfer();
    const resend = g.sock.sentOf('transferHost');
    ok(resend.length === 1 && resend[0].targetPlayerId === 'p1', 'new host can send its own transfer request');
  }

  console.log('\n[T4] roster/offline/leave/countdown/permission changes clear stale confirmations');
  {
    const h = hostLobby();
    h.session.openHostTransfer();
    h.session.selectHostTransferTarget('p2');
    h.session.confirmHostTransfer();
    ok(st(h).transferHostSubmitting, 'pending before target goes offline');
    const p2Offline = [
      member('p1', '小桃', { isHost: true, ready: true }),
      member('p2', '阿澈', { ready: false, online: false }),
      member('p3', '掉线队友', { online: false }),
      member('ai_1', '桃桃', { isAI: true, aiControlled: true }),
    ];
    h.sock.receive(roomLobby({ members: p2Offline }));
    ok(st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'target going offline clears stale confirmation and pending submit');
    ok(st(h).transferHostOpen === true && st(h).room.hostId === 'p1', 'picker may stay open for another teammate, host unchanged, no auto-switch');

    h.session.selectHostTransferTarget('p2');
    ok(st(h).transferHostTargetId === null, 'offline member cannot be reselected');

    // target leaves (removed from roster)
    const p2Back = [
      member('p1', '小桃', { isHost: true, ready: true }),
      member('p2', '阿澈', { ready: true }),
      member('p3', '掉线队友', { online: false }),
      member('ai_1', '桃桃', { isAI: true, aiControlled: true }),
    ];
    h.sock.receive(roomLobby({ members: p2Back }));
    h.session.selectHostTransferTarget('p2');
    const p2Left = p2Back.filter((m) => m.playerId !== 'p2');
    h.sock.receive(roomLobby({ members: p2Left }));
    ok(st(h).transferHostOpen && st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'target leaving clears stale confirmation without selecting someone else');
    h.session.confirmHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 1, 'lost target cannot be confirmed');

    // countdown clears picker entirely
    h.sock.receive(roomLobby({ members: p2Back }));
    h.session.selectHostTransferTarget('p2');
    h.sock.receive(roomLobby({ phase: 'countdown', countdownMs: 3000, members: p2Back, matchId: null }));
    ok(!st(h).transferHostOpen && st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'countdown clears transfer picker and confirmation');
    h.session.confirmHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 1, 'confirm during countdown sends nothing');

    // permission change broadcast closes picker without sending
    h.sock.receive(roomLobby({ members: p2Back }));
    h.session.openHostTransfer();
    h.session.selectHostTransferTarget('p2');
    const transferred = p2Back.map((m) => ({ ...m, isHost: m.playerId === 'p2' }));
    h.sock.receive(roomLobby({ hostId: 'p2', members: transferred }));
    ok(!st(h).transferHostOpen && st(h).transferHostTargetId === null && st(h).transferHostSubmitting === false, 'permission change broadcast clears transfer picker/confirmation');
    h.session.confirmHostTransfer();
    ok(h.sock.sentOf('transferHost').length === 1, 'old host cannot confirm after permission broadcast');

    // disconnect clears picker
    const h2 = hostLobby();
    h2.session.openHostTransfer();
    h2.session.selectHostTransferTarget('p2');
    h2.sock.serverClose(1006, 'network');
    ok(st(h2).connection === 'reconnecting', 'disconnect enters reconnect');
    ok(!st(h2).transferHostOpen && st(h2).transferHostTargetId === null && st(h2).transferHostSubmitting === false, 'disconnect clears stale transfer confirmation');
  }

  console.log(`\nHOST TRANSFER SESSION PASS — ${passed} checks`);
} finally {
  await vite.close();
}
