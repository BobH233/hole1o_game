// 背压恢复真实出站量回归：用真实本机回环 WS 发送实际 JSON 字节，并按连接模拟有限带宽排空。
// 覆盖：8 人 seed12 大 full 开局/重连/小游戏结束后的 1 秒停顿、再次停顿、小/大 full、
// requestFull 约束、长期过慢、硬阈值以及结算后无帧可补时的 full 恢复。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_MS,
  LAST_FRAME,
  type PartyMessage,
  type ServerMessage,
} from '../../shared/protocol';
import { PartyDirector } from '../src/party';
import type { ClientConnection } from '../src/server';
import {
  TestClient,
  advanceDrained,
  createHarness,
  flush,
  place,
  testLayout,
  waitUntil,
  type Harness,
} from './helpers';

const SEED = 12;
const SOFT = 256 * 1024;
const HARD = 2 * 1024 * 1024;
const KIB = 1024;

function seedRandom(seed: number): () => number {
  let calls = 0;
  return () => {
    calls += 1;
    if (calls <= 6) return 0.234567; // 房间码 6 位
    return (seed + 0.25) / 0xffffffff; // 下一次 nextSeed 精确得到 seed
  };
}

function connFor(h: Harness, client: TestClient): ClientConnection {
  const conn = [...h.server.connections].find((c) => c.playerId === client.playerId);
  if (!conn) throw new Error('connection not found for client');
  return conn;
}

interface SendRecord {
  kind: 'full' | 'delta' | 'party' | 'other';
  bytes: number;
  tick: number | null;
  atMs: number;
}

class LimitedLink {
  pending = 0;
  rateBytesPerSec: number;
  paused = true;
  sends: SendRecord[] = [];
  private drainRemainder = 0;
  private readonly ws: ClientConnection['ws'];
  private readonly origSend: ClientConnection['ws']['send'];
  private readonly now: () => number;

  constructor(conn: ClientConnection, rateBytesPerSec: number, now: () => number) {
    this.ws = conn.ws;
    this.rateBytesPerSec = rateBytesPerSec;
    this.now = now;
    this.origSend = conn.ws.send.bind(conn.ws) as ClientConnection['ws']['send'];
    const self = this;
    Object.defineProperty(conn.ws, 'send', {
      configurable: true,
      writable: true,
      value: function patchedSend(data: unknown, ...args: unknown[]) {
        // 仍经真实本机回环 WS 发出；只按实际负载字节累积模拟发送队列。
        const result = (self.origSend as (...a: unknown[]) => unknown).call(self.ws, data, ...args);
        let bytes = 0;
        let payload: string | null = null;
        if (typeof data === 'string') {
          payload = data;
          bytes = Buffer.byteLength(data);
        } else if (Buffer.isBuffer(data)) {
          bytes = data.length;
        } else if (Array.isArray(data)) {
          bytes = Buffer.concat(
            data.map((x) => (Buffer.isBuffer(x) ? x : Buffer.from(x as ArrayBuffer))),
          ).length;
        } else if (data instanceof ArrayBuffer) {
          bytes = data.byteLength;
        }
        self.pending += bytes;
        let kind: SendRecord['kind'] = 'other';
        if (payload !== null) {
          if (payload.startsWith('{"type":"full"')) kind = 'full';
          else if (payload.startsWith('{"type":"delta"')) kind = 'delta';
          else if (payload.startsWith('{"type":"party"')) kind = 'party';
        }
        let tick: number | null = null;
        if ((kind === 'full' || kind === 'delta') && payload) {
          const m = /"tick":(-?\d+)/.exec(payload.slice(0, 400));
          if (m) tick = Number(m[1]);
        }
        self.sends.push({ kind, bytes, tick, atMs: self.now() });
        return result;
      },
    });
    Object.defineProperty(conn.ws, 'bufferedAmount', {
      configurable: true,
      get: () => self.pending,
    });
  }

  drain(ms: number): void {
    if (this.paused || this.rateBytesPerSec <= 0 || ms <= 0) return;
    const exact = (this.rateBytesPerSec * ms) / 1000 + this.drainRemainder;
    const whole = Math.floor(exact);
    this.drainRemainder = exact - whole;
    this.pending = Math.max(0, this.pending - whole);
  }

  counts(kind?: SendRecord['kind']): number {
    return kind ? this.sends.filter((s) => s.kind === kind).length : this.sends.length;
  }
}

interface StepInfo {
  step: number;
  elapsedMs: number;
  pending: number;
  sendsThisStep: number;
  fullsThisStep: number;
  deltasThisStep: number;
}

async function driveLink(
  h: Harness,
  link: LimitedLink,
  opts: {
    evalStartedAt: number;
    durationMs: number;
    isPaused: (elapsedBeforeMs: number) => boolean;
  },
): Promise<StepInfo[]> {
  const log: StepInfo[] = [];
  const steps = Math.ceil(opts.durationMs / 50);
  let prevSends = 0;
  let prevFulls = 0;
  let prevDeltas = 0;
  for (let step = 0; step < steps; step++) {
    const elapsedBefore = h.clock.now() - opts.evalStartedAt;
    link.paused = opts.isPaused(elapsedBefore);
    if (!link.paused) link.drain(50);
    h.clock.advance(50);
    await flush(3);
    const sends = link.counts();
    const fulls = link.counts('full');
    const deltas = link.counts('delta');
    log.push({
      step,
      elapsedMs: h.clock.now() - opts.evalStartedAt,
      pending: link.pending,
      sendsThisStep: sends - prevSends,
      fullsThisStep: fulls - prevFulls,
      deltasThisStep: deltas - prevDeltas,
    });
    prevSends = sends;
    prevFulls = fulls;
    prevDeltas = deltas;
  }
  return log;
}

function sendsSince(link: LimitedLink, atOrAfterMs: number): SendRecord[] {
  return link.sends.filter((s) => s.atMs >= atOrAfterMs);
}

function firstSendAfter(link: LimitedLink, kind: SendRecord['kind'], atOrAfterMs: number): SendRecord | null {
  return sendsSince(link, atOrAfterMs).find((s) => s.kind === kind) ?? null;
}

async function openRoom(h: Harness, names: string[]): Promise<TestClient[]> {
  const host = await h.connect();
  host.send({ type: 'createRoom', name: names[0] });
  await host.waitFor((m) => m.type === 'welcome');
  const clients = [host];
  for (let i = 1; i < names.length; i++) {
    const c = await h.connect();
    c.send({ type: 'joinRoom', code: host.roomId!, name: names[i] });
    await c.waitFor((m) => m.type === 'welcome');
    clients.push(c);
  }
  for (const c of clients) {
    await c.waitFor(
      (m) => m.type === 'roomState' && m.members.length === names.length,
    );
  }
  await flush();
  return clients;
}

async function readyAll(h: Harness, clients: TestClient[]): Promise<void> {
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  for (const c of clients) {
    await c.waitFor(
      (m) =>
        m.type === 'roomState' &&
        m.members.length === clients.length &&
        m.members.every((x) => x.ready),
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
  await flush(3);
}

async function openEightSeed12(h: Harness): Promise<TestClient[]> {
  const clients = await openRoom(h, ['玩家1', '玩家2', '玩家3', '玩家4', '玩家5', '玩家6', '玩家7', '玩家8']);
  await readyAll(h, clients);
  return clients;
}

function deltaCount(client: TestClient): number {
  return client.messages.filter((m) => m.type === 'delta').length;
}

function fullCount(client: TestClient): number {
  return client.messages.filter((m) => m.type === 'full').length;
}

function lastParty(client: TestClient): PartyMessage | undefined {
  return (client.messages.filter((m) => m.type === 'party') as PartyMessage[]).at(-1);
}

function assertHealthy(label: string, client: TestClient, fullsBefore: number, deltasBefore: number, minDeltas: number): void {
  assert.equal(client.viewMismatches, 0, `${label}: 正常端视图差量全部连续`);
  assert.equal(fullCount(client) - fullsBefore, 0, `${label}: 正常端不重发 full`);
  assert.ok(deltaCount(client) - deltasBefore >= minDeltas, `${label}: 正常端持续收到差量`);
}

test('8人seed12大full：1s停顿后512/256KiB/s均只补一次最新full并持续恢复差量，正常端不受影响', async () => {
  for (const rateKiB of [512, 256]) {
    const rate = rateKiB * KIB;
    const h = await createHarness({ random: seedRandom(SEED) });
    try {
      const clients = await openEightSeed12(h);
      const healthy = clients[0];
      const slow = clients[1];
      const slowConn = connFor(h, slow);
      const link = new LimitedLink(slowConn, rate, () => h.clock.now());
      link.paused = true;
      await startToFull(h, clients[0], clients);
      const room = h.server.getRoom(clients[0].roomId!)!;
      const fullBytes = Buffer.byteLength(JSON.stringify(slow.full!));
      assert.ok(fullBytes > SOFT, `seed12 8人 full 应超过256KiB软阈值（实际 ${fullBytes}）`);

      const healthyFullsBefore = fullCount(healthy);
      const healthyDeltasBefore = deltaCount(healthy);
      const t0 = h.clock.now();
      const pauseMs = 1000;
      await driveLink(h, link, {
        evalStartedAt: t0,
        durationMs: pauseMs + 5000,
        isPaused: (elapsed) => elapsed < pauseMs,
      });
      const resumeAt = t0 + pauseMs;
      const postSends = sendsSince(link, resumeAt);
      const postFulls = postSends.filter((s) => s.kind === 'full');
      const postDeltas = postSends.filter((s) => s.kind === 'delta');
      const firstFull = firstSendAfter(link, 'full', resumeAt);
      const lastFull = postFulls.at(-1) ?? null;
      const lastDelta = postDeltas.at(-1) ?? null;
      const lastFullTick = lastFull?.tick ?? null;
      const lastDeltaTick = lastDelta?.tick ?? null;

      assert.equal(postFulls.length, 1, `${rateKiB}KiB/s: 恢复期只补一次最新 full，不再循环`);
      assert.ok(firstFull !== null && firstFull.tick !== null && firstFull.tick > 0, '恢复 full 为当前最新 tick');
      assert.ok(firstFull.atMs - resumeAt <= 1000, `${rateKiB}KiB/s: 首次恢复 full 时间有界`);
      assert.ok(postDeltas.length >= 80, `${rateKiB}KiB/s: 恢复后持续发差量（${postDeltas.length}）`);
      assert.ok(lastFullTick !== null && lastDeltaTick !== null && lastDeltaTick > lastFullTick, '恢复后差量继续推进');
      assert.ok(lastDeltaTick !== null && lastDeltaTick >= room.match!.tick - 2, '慢端最终追上当前帧');
      assert.equal(slow.viewMismatches, 0, `${rateKiB}KiB/s: 慢端 full/delta 基线全程连续`);
      assert.ok(link.pending <= SOFT, `${rateKiB}KiB/s: 恢复后积压回落到软阈值内（${link.pending}）`);
      assertHealthy(`${rateKiB}KiB/s`, healthy, healthyFullsBefore, healthyDeltasBefore, 100);
      assert.ok(lastDelta !== null, '存在恢复差量');
    } finally {
      await h.close();
    }
  }
});

test('重连在大full+1s停顿后按256/512KiB/s只补一次最新full，旧连接关闭且差量连续', async () => {
  for (const rateKiB of [512, 256]) {
    const rate = rateKiB * KIB;
    const h = await createHarness({ random: seedRandom(SEED) });
    try {
      const clients = await openEightSeed12(h);
      const healthy = clients[0];
      await startToFull(h, clients[0], clients);
      const room = h.server.getRoom(clients[0].roomId!)!;
      const matchId = room.match!.matchId;
      for (let i = 0; i < 10; i++) {
        h.clock.advance(50);
        await flush(2);
      }
      const target = clients[1];
      const oldConn = connFor(h, target);
      const existing = new Set(h.server.connections);
      const replacement = await h.connect();
      const newConn = [...h.server.connections].find((c) => !existing.has(c))!;
      const link = new LimitedLink(newConn, rate, () => h.clock.now());
      link.paused = true;
      replacement.send({
        type: 'reconnect',
        roomId: room.code,
        matchId,
        playerId: target.playerId!,
        reconnectToken: target.token!,
      });
      await waitUntil(() => room.frameControls.some((c) => c.kind === 'reconnect'));
      h.clock.advance(50);
      await flush(3);
      await replacement.waitFor((m) => m.type === 'full');
      const reconnectFull = link.sends.find((s) => s.kind === 'full');
      assert.ok(reconnectFull && reconnectFull.bytes > SOFT, '重连 full 同样超过软阈值');
      assert.equal(oldConn.closed, true, '旧连接被接管关闭');

      const healthyFullsBefore = fullCount(healthy);
      const healthyDeltasBefore = deltaCount(healthy);
      const t0 = h.clock.now();
      const pauseMs = 1000;
      await driveLink(h, link, {
        evalStartedAt: t0,
        durationMs: pauseMs + 5000,
        isPaused: (elapsed) => elapsed < pauseMs,
      });
      const resumeAt = t0 + pauseMs;
      const postSends = sendsSince(link, resumeAt);
      const postFulls = postSends.filter((s) => s.kind === 'full');
      const postDeltas = postSends.filter((s) => s.kind === 'delta');
      assert.equal(postFulls.length, 1, `${rateKiB}KiB/s: 重连停顿恢复只补一次最新 full`);
      assert.ok(postDeltas.length >= 80, `${rateKiB}KiB/s: 重连恢复后差量持续（${postDeltas.length}）`);
      const firstFull = postFulls[0];
      const lastDelta = postDeltas.at(-1)!;
      assert.ok(firstFull.tick !== null && firstFull.tick > reconnectFull.tick!);
      assert.ok(lastDelta.tick !== null && lastDelta.tick > firstFull.tick!);
      assert.ok(lastDelta.tick! >= room.match!.tick - 2, `${rateKiB}KiB/s: 重连端追上当前帧`);
      assert.equal(replacement.viewMismatches, 0, `${rateKiB}KiB/s: 重连后视图基线连续`);
      assert.ok(link.pending <= SOFT, `${rateKiB}KiB/s: 重连恢复后积压回落`);
      assertHealthy(`${rateKiB}KiB/s 重连`, healthy, healthyFullsBefore, healthyDeltasBefore, 100);
      assert.equal(replacement.full!.you.playerId, target.playerId);
    } finally {
      await h.close();
    }
  }
});

test('小游戏结束遇1s停顿后256/512KiB/s恢复一次full，party清理送达且正常端持续收帧', async () => {
  for (const rateKiB of [512, 256]) {
    const rate = rateKiB * KIB;
    const h = await createHarness({ random: seedRandom(SEED) });
    try {
      const clients = await openEightSeed12(h);
      await startToFull(h, clients[0], clients);
      const room = h.server.getRoom(clients[0].roomId!)!;
      const match = room.match!;
      const host = clients[0];
      const hostSeat = match.seats.find((s) => s.playerId === host.playerId)!;
      place(match, hostSeat.index, 0, 0, { r: 2, shieldUntil: 0, alive: true });
      for (const c of clients.slice(1)) {
        const s = match.seats.find((x) => x.playerId === c.playerId)!;
        place(match, s.index, 40 + s.index, 0, { r: 1, shieldUntil: 0, alive: true });
      }
      const director = new PartyDirector(match, () => 0.76);
      room.party = director;
      (director as unknown as { markers: unknown[] }).markers = [
        { kind: 'game', id: 'g-test', x: 0, z: 0, expiresTick: match.tick + 10 },
      ];
      h.clock.advance(50);
      await flush(4);
      await host.waitFor((m) => m.type === 'party' && !!m.state.game);
      await flush(2);
      const game = director.view(host.playerId!, h.clock.now()).game!;
      h.clock.advance(Math.max(0, game.closeMs - h.clock.now() - 50));
      await flush(2);

      const slow = clients[1];
      const healthy = clients[0];
      const slowConn = connFor(h, slow);
      const link = new LimitedLink(slowConn, rate, () => h.clock.now());
      link.paused = true;
      h.clock.advance(50);
      await flush(4);
      await slow.waitFor((m) => m.type === 'full' && m.tick === match.tick);
      const partyBefore = lastParty(slow);
      assert.ok(partyBefore, '小游戏期间存在 party 消息');

      const healthyFullsBefore = fullCount(healthy);
      const healthyDeltasBefore = deltaCount(healthy);
      const t0 = h.clock.now();
      const pauseMs = 1000;
      await driveLink(h, link, {
        evalStartedAt: t0,
        durationMs: pauseMs + 5000,
        isPaused: (elapsed) => elapsed < pauseMs,
      });
      const resumeAt = t0 + pauseMs;
      const postSends = sendsSince(link, resumeAt);
      const postFulls = postSends.filter((s) => s.kind === 'full');
      const postDeltas = postSends.filter((s) => s.kind === 'delta');
      assert.equal(postFulls.length, 1, `${rateKiB}KiB/s: 小游戏恢复只补一次最新 full`);
      assert.ok(postDeltas.length >= 75, `${rateKiB}KiB/s: 小游戏后差量恢复（${postDeltas.length}）`);
      const lastDeltaTick = postDeltas.at(-1)?.tick ?? null;
      assert.ok(lastDeltaTick !== null && lastDeltaTick > (postFulls[0].tick ?? -1));
      assert.equal(slow.viewMismatches, 0, `${rateKiB}KiB/s: 小游戏恢复后视图基线连续`);
      const lastPartyMsg = lastParty(slow);
      assert.ok(lastPartyMsg, '清理 party 消息已到达');
      assert.equal(
        (lastPartyMsg.state.game as unknown),
        undefined,
        `${rateKiB}KiB/s: 最后一条 party 已清除小游戏弹窗`,
      );
      assert.equal(lastPartyMsg.state.funPrompt, undefined, '趣味弹窗不被残留');
      assert.ok(link.pending <= SOFT, `${rateKiB}KiB/s: 小游戏恢复后积压回落`);
      assertHealthy(`${rateKiB}KiB/s 小游戏`, healthy, healthyFullsBefore, healthyDeltasBefore, 100);
    } finally {
      await h.close();
    }
  }
});

test('再次停顿：256KiB/s下先恢复再遇第二次1s停顿仍各有界排空，不回到full循环', async () => {
  const h = await createHarness({ random: seedRandom(SEED) });
  try {
    const clients = await openEightSeed12(h);
    const healthy = clients[0];
    const slow = clients[1];
    const slowConn = connFor(h, slow);
    const link = new LimitedLink(slowConn, 256 * KIB, () => h.clock.now());
    link.paused = true;
    await startToFull(h, clients[0], clients);
    const room = h.server.getRoom(clients[0].roomId!)!;
    const healthyFullsBefore = fullCount(healthy);
    const healthyDeltasBefore = deltaCount(healthy);
    const t0 = h.clock.now();
    const firstPauseEnd = 1000;
    const secondPauseStart = 2000;
    const secondPauseEnd = 3000;
    const log = await driveLink(h, link, {
      evalStartedAt: t0,
      durationMs: 8500,
      isPaused: (elapsed) =>
        elapsed < firstPauseEnd || (elapsed >= secondPauseStart && elapsed < secondPauseEnd),
    });

    const firstResumeAt = t0 + firstPauseEnd;
    const secondResumeAt = t0 + secondPauseEnd;
    const allPost = sendsSince(link, firstResumeAt);
    const postFulls = allPost.filter((s) => s.kind === 'full');
    const postDeltas = allPost.filter((s) => s.kind === 'delta');
    const firstRecoveryFull = firstSendAfter(link, 'full', firstResumeAt);
    const secondRecoveryFull = firstSendAfter(link, 'full', secondResumeAt);
    assert.ok(firstRecoveryFull && firstRecoveryFull.atMs - firstResumeAt <= 1200, '第一次停顿后按低水位恢复');
    assert.ok(secondRecoveryFull && secondRecoveryFull.atMs - secondResumeAt <= 1800, '第二次停顿后按低水位恢复');
    assert.ok(postFulls.length >= 2 && postFulls.length <= 3, `两次停顿后恢复 full 有界（${postFulls.length}）`);
    assert.ok(postDeltas.length >= 85, `第二次恢复后持续差量（${postDeltas.length}）`);
    const lastFull = postFulls.at(-1)!;
    const lastDelta = postDeltas.at(-1)!;
    assert.ok(lastFull.tick !== null && lastDelta.tick !== null && lastDelta.tick > lastFull.tick);
    assert.ok(lastDelta.tick! >= room.match!.tick - 2, '再次停顿恢复后追上当前帧');
    assert.equal(slow.viewMismatches, 0, '再次停顿前后视图基线连续');
    assert.ok(link.pending <= SOFT, `最终积压回落（${link.pending}）`);
    const secondHalf = log.filter((s) => s.elapsedMs >= secondPauseEnd);
    assert.ok(secondHalf.some((s) => s.deltasThisStep > 0), '第二次恢复后差量恢复');
    assertHealthy('再次停顿', healthy, healthyFullsBefore, healthyDeltasBefore, 150);
  } finally {
    await h.close();
  }
});

test('小full（低于软阈值）遇1s停顿后按低水位恢复，不因大full宽限逻辑失效', async () => {
  const SMALL_SOFT = 2048;
  const SMALL_HARD = 32768;
  const h = await createHarness({
    layoutFactory: (seed) => testLayout({ seed }),
    config: { backpressureSoftBytes: SMALL_SOFT, backpressureHardBytes: SMALL_HARD },
  });
  try {
    const clients = await openRoom(h, ['玩家1', '玩家2']);
    await readyAll(h, clients);
    const slow = clients[1];
    const healthy = clients[0];
    const slowConn = connFor(h, slow);
    const link = new LimitedLink(slowConn, 32 * KIB, () => h.clock.now());
    link.paused = true;
    await startToFull(h, clients[0], clients);
    const room = h.server.getRoom(clients[0].roomId!)!;
    const fullBytes = Buffer.byteLength(JSON.stringify(slow.full!));
    assert.ok(fullBytes < SMALL_SOFT, `小 full 应低于软阈值（实际 ${fullBytes}）`);
    const healthyFullsBefore = fullCount(healthy);
    const healthyDeltasBefore = deltaCount(healthy);
    const t0 = h.clock.now();
    await driveLink(h, link, {
      evalStartedAt: t0,
      durationMs: 1000 + 3000,
      isPaused: (elapsed) => elapsed < 1000,
    });
    const resumeAt = t0 + 1000;
    const postSends = sendsSince(link, resumeAt);
    const postFulls = postSends.filter((s) => s.kind === 'full');
    const postDeltas = postSends.filter((s) => s.kind === 'delta');
    assert.equal(postFulls.length, 1, '小 full 恢复也只补一次最新 full');
    assert.ok(postDeltas.length >= 40, `小 full 恢复后差量持续（${postDeltas.length}）`);
    const lastDelta = postDeltas.at(-1)!;
    assert.ok(lastDelta.tick !== null && lastDelta.tick > (postFulls[0].tick ?? -1));
    assert.ok(lastDelta.tick! >= room.match!.tick - 2);
    assert.equal(slow.viewMismatches, 0);
    assert.ok(link.pending <= SMALL_SOFT, `小 full 恢复后积压回落（${link.pending}）`);
    assertHealthy('小full', healthy, healthyFullsBefore, healthyDeltasBefore, 50);
  } finally {
    await h.close();
  }
});

test('长期过慢：宽限耗尽后软阈值继续跳过并待全量，硬阈值不绕过且不拖累其他连接', async () => {
  const h = await createHarness({ random: seedRandom(SEED) });
  try {
    const clients = await openEightSeed12(h);
    const healthy = clients[0];
    const slow = clients[1];
    const slowConn = connFor(h, slow);
    const link = new LimitedLink(slowConn, 128 * KIB, () => h.clock.now());
    link.paused = true;
    await startToFull(h, clients[0], clients);
    const healthyFullsBefore = fullCount(healthy);
    const healthyDeltasBefore = deltaCount(healthy);
    const t0 = h.clock.now();
    const pauseMs = 1000;
    const postMs = 6000;
    const log = await driveLink(h, link, {
      evalStartedAt: t0,
      durationMs: pauseMs + postMs,
      isPaused: (elapsed) => elapsed < pauseMs,
    });
    const postLog = log.filter((s) => s.elapsedMs > pauseMs);
    const resumeAt = t0 + pauseMs;
    const postSends = sendsSince(link, resumeAt);
    const postFulls = postSends.filter((s) => s.kind === 'full');
    const postDeltas = postSends.filter((s) => s.kind === 'delta');
    const skippedFrames = postLog.filter((s) => s.sendsThisStep === 0).length;
    assert.equal(slowConn.closed, false, '未达硬阈值连接仍保留等待重连');
    assert.ok(link.pending <= HARD, '积压未超过硬阈值');
    assert.ok(skippedFrames >= 20, `持续过慢时软阈值跳过继续生效（跳过 ${skippedFrames} 帧）`);
    assert.ok(postDeltas.length < postLog.length * 0.75, '不是每帧都发送差量');
    assert.ok(postFulls.length >= 1 && postFulls.length <= 3, `慢端仅有限次补 full（${postFulls.length}）`);
    if (postFulls.length >= 2) {
      for (let i = 1; i < postFulls.length; i++) {
        assert.ok(postFulls[i].atMs - postFulls[i - 1].atMs >= 1500, '重复 full 间隔有界，非每帧循环');
      }
    }
    assert.equal(slow.viewMismatches, 0, '慢端每次 full/已发 delta 基线仍连续');
    assertHealthy('长期过慢', healthy, healthyFullsBefore, healthyDeltasBefore, 130);
  } finally {
    await h.close();
  }
});

test('硬阈值：大full宽限期内缓冲超过2MB等价硬阈值仍立即断开，宽限不绕过硬阈值', async () => {
  const HARD_SMALL = 300 * KIB; // > 软阈值 256KiB 且 > seed12 full，便于由后续差量推过硬阈值
  const h = await createHarness({
    random: seedRandom(SEED),
    config: { backpressureHardBytes: HARD_SMALL },
  });
  try {
    const clients = await openEightSeed12(h);
    const healthy = clients[0];
    const slow = clients[1];
    const slowConn = connFor(h, slow);
    const link = new LimitedLink(slowConn, 0, () => h.clock.now()); // 完全不排空
    link.paused = false;
    await startToFull(h, clients[0], clients);
    const healthyDeltasBefore = deltaCount(healthy);
    let frames = 0;
    while (frames < 25 && !slowConn.closed) {
      h.clock.advance(50);
      await flush(3);
      frames += 1;
    }
    await waitUntil(() => slowConn.closed && slow.closed, 2000);
    assert.ok(frames < 25, `达到硬阈值后应断开（实际 ${frames} 帧），不得被宽限绕过`);
    assert.ok(link.pending > SOFT, '确有超过软阈值的积压');
    assert.ok(link.sends.filter((s) => s.kind === 'delta').length <= 6, '超过硬阈值前只进行了有限次发送');
    assert.equal(healthy.closed, false, '其他连接不受影响');
    assertHealthy('硬阈值', healthy, fullCount(healthy), healthyDeltasBefore, frames);
  } finally {
    await h.close();
  }
});

test('有界排空余量到期后恢复软阈值；清除余量后按低水位补最新full且基线连续', async () => {
  const SOFT_SMALL = 1024;
  const HARD_SMALL = 8192;
  const h = await createHarness({
    layoutFactory: (seed) => testLayout({ seed }),
    config: { backpressureSoftBytes: SOFT_SMALL, backpressureHardBytes: HARD_SMALL },
  });
  try {
    const clients = await openRoom(h, ['玩家1', '玩家2']);
    await readyAll(h, clients);
    const slowConn = connFor(h, clients[1]);
    let buffered = SOFT_SMALL + 1;
    Object.defineProperty(slowConn.ws, 'bufferedAmount', {
      configurable: true,
      get: () => buffered,
    });
    await startToFull(h, clients[0], clients);
    const room = h.server.getRoom(clients[0].roomId!)!;
    // 发送后缓冲略高于软阈值，属于「刚发送 full」的有界排空宽限；60 帧(3s)后宽限到期必须跳过。
    let deltasBeforeExpire = deltaCount(clients[1]);
    for (let i = 0; i < 58; i++) {
      h.clock.advance(50);
      await flush(1);
    }
    assert.equal(slowConn.needsFull, false, '宽限期内尚待排空，不立即丢帧');
    assert.ok(deltaCount(clients[1]) - deltasBeforeExpire >= 20, '宽限期内允许继续发差量排空');
    for (let i = 0; i < 8; i++) {
      h.clock.advance(50);
      await flush(2);
    }
    assert.equal(slowConn.needsFull, true, '宽限时间有界，持续超软积压最终按软阈值跳过并待全量');
    const deltasAtSkip = deltaCount(clients[1]);
    h.clock.advance(50);
    await flush(2);
    assert.equal(deltaCount(clients[1]), deltasAtSkip, '宽限到期后跳帧不再发送差量');
    assert.ok(deltasAtSkip > deltasBeforeExpire, '宽限期内确有差量发送');

    // 排空到低水位后仅补一次最新 full，随后恢复差量并保持基线连续。
    buffered = 0;
    const fullsBefore = fullCount(clients[1]);
    const tickBefore = room.match!.tick;
    h.clock.advance(50);
    await flush(3);
    await clients[1].waitFor((m) => m.type === 'full' && m.tick > tickBefore);
    assert.equal(fullCount(clients[1]), fullsBefore + 1, '仅补一次最新 full');
    assert.equal(slowConn.needsFull, false);
    h.clock.advance(50);
    await flush(3);
    const lastDelta = clients[1].deltas.at(-1)!;
    assert.equal(lastDelta.baseTick, clients[1].full!.tick, '补 full 后首帧 delta 基线等于 full tick');
    assert.equal(clients[1].viewMismatches, 0);
  } finally {
    await h.close();
  }
});

test('requestFull 在对局中受背压约束不叠加full；结算后无tick时 requestFull/重连仍立即返回终局full', async () => {
  const h = await createHarness({ layoutFactory: (seed) => testLayout({ seed }) });
  try {
    const clients = await openRoom(h, ['玩家1', '玩家2']);
    await readyAll(h, clients);
    await startToFull(h, clients[0], clients);
    const [a, b] = clients;
    const room = h.server.getRoom(a.roomId!)!;
    const matchId = a.full!.matchId;
    const connA = connFor(h, a);
    let bufferedA = SOFT / 2 + 1000;
    Object.defineProperty(connA.ws, 'bufferedAmount', {
      configurable: true,
      get: () => bufferedA,
    });

    // 对局中：低于软但高于低水位时请求全量 → 不立即叠发，标记待补全，排空到低水位后只补一次。
    const fullsBefore = fullCount(a);
    a.send({ type: 'requestFull', roomId: a.roomId!, matchId });
    a.send({ type: 'requestFull', roomId: a.roomId!, matchId });
    await flush(4);
    assert.equal(fullCount(a), fullsBefore, '积压未排空时不立即下发 full');
    assert.equal(connA.needsFull, true, 'requestFull 被延迟到低水位');
    h.clock.advance(50);
    await flush(3);
    assert.equal(fullCount(a), fullsBefore, '仍高于低水位时继续等待');
    bufferedA = 0;
    const tickBeforeRecovery = room.match!.tick;
    h.clock.advance(50);
    await flush(3);
    await a.waitFor((m) => m.type === 'full' && m.tick > tickBeforeRecovery);
    assert.equal(fullCount(a), fullsBefore + 1, '排空后只补一次最新 full');
    assert.equal(connA.needsFull, false);
    h.clock.advance(50);
    await flush(3);
    assert.equal(a.deltas.at(-1)!.baseTick, a.full!.tick);
    assert.equal(a.viewMismatches, 0);

    // 推进到结算：ended 后没有游戏 tick 兜底，但 requestFull 与重连必须仍立即得到终局 full。
    await advanceDrained(h, 2400 - room.match!.tick - 1, 16);
    await a.waitFor((m) => m.type === 'result' && m.matchId === matchId);
    await b.waitFor((m) => m.type === 'result' && m.matchId === matchId);
    await flush();
    assert.equal(room.phase, 'ended');
    assert.equal(room.match!.tick, LAST_FRAME);
    const frozenResult = JSON.stringify(a.results[0].result);

    bufferedA = SOFT + 4096; // 高于软阈值但仍低于硬阈值
    const endedFullsBefore = fullCount(a);
    a.send({ type: 'requestFull', roomId: a.roomId!, matchId });
    const endedFull = (await a.waitForNew((m) => m.type === 'full' && m.tick === LAST_FRAME)) as Extract<ServerMessage, { type: 'full' }>;
    await flush(2);
    assert.equal(endedFull.phase, 'ended');
    assert.ok(endedFull.result !== null);
    assert.equal(JSON.stringify(endedFull.result), frozenResult, '终局 full 携带冻结结果，不被背压保护吞掉');
    assert.equal(fullCount(a), endedFullsBefore + 1);
    assert.equal(connA.needsFull, false);

    // 结算后重连即使缓冲高于软阈值也必须立即拿到终局 full（无帧可等）。
    const bToken = b.token!;
    const bPlayerId = b.playerId!;
    await b.close();
    await waitUntil(() => room.humans.find((m) => m.playerId === bPlayerId)?.conn === null);
    const existing = new Set(h.server.connections);
    const replacement = await h.connect();
    const newConn = [...h.server.connections].find((c) => !existing.has(c))!;
    Object.defineProperty(newConn.ws, 'bufferedAmount', { configurable: true, get: () => SOFT + 1024 });
    replacement.send({
      type: 'reconnect',
      roomId: room.code,
      matchId,
      playerId: bPlayerId,
      reconnectToken: bToken,
    });
    const reconnectFull = (await replacement.waitFor((m) => m.type === 'full' && m.tick === LAST_FRAME)) as Extract<ServerMessage, { type: 'full' }>;
    await flush(2);
    assert.equal(reconnectFull.phase, 'ended');
    assert.equal(reconnectFull.you.playerId, bPlayerId);
    assert.equal(JSON.stringify(reconnectFull.result), frozenResult, '结算重连不因背压丢失终局结果');
    assert.equal(replacement.viewMismatches, 0);
  } finally {
    await h.close();
  }
});
