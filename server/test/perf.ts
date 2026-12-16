// 满房性能与出站量测量（可复测）：npm run test:perf
//
// 计量范围：
//   A. 引擎单帧耗时：Match.stepFrame（含移动/AI/碰撞/互吞/物品/道具/事件/结算）+ buildDelta + JSON 序列化，
//      不含网络发送与客户端处理；8 真人席与 2 真人 + 6 AI 补位各跑完整 2400 帧。
//   B. 真实 WS 满房（8 真人连接）：手动时钟 20Hz 推进 2400 帧并逐段排空套接字，
//      统计端到端挂钟耗时、每客户端与服务端实际发送字节（JSON 文本 UTF-8 字节数）、初始全量大小、
//      差量数量与平均大小；不包含客户端渲染/预测耗时。

import {
  PLAYER_COLORS,
  TICK_MS,
  AI_ROSTER,
  type RoundLayout,
} from '../../shared/protocol';
import { ManualClock } from '../src/clock';
import { buildRoundLayout, mulberry32 } from '../src/layout';
import { Match, type MatchSeatConfig, type StepOutput } from '../src/match';
import {
  advanceDrained,
  createHarness,
  deterministicBytes,
  flush,
  type TestClient,
} from './helpers';

function makeSeats(humanCount: number, aiCount: number): MatchSeatConfig[] {
  const seats: MatchSeatConfig[] = [];
  for (let i = 0; i < humanCount; i++) {
    const c = PLAYER_COLORS[i % PLAYER_COLORS.length];
    seats.push({
      playerId: `h${i + 1}`,
      name: `玩家${i + 1}`,
      isHuman: true,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
    });
  }
  for (let i = 0; i < aiCount; i++) {
    const c = PLAYER_COLORS[(humanCount + i) % PLAYER_COLORS.length];
    const r = AI_ROSTER[i % AI_ROSTER.length];
    seats.push({
      playerId: `ai_${i + 1}`,
      name: r.name,
      isHuman: false,
      colorId: c.id,
      colorA: c.colorA,
      colorB: c.colorB,
      colorC: c.colorC,
      ai: { aggression: r.aggression, caution: r.caution, speed: r.speed },
    });
  }
  return seats;
}

interface EngineBench {
  label: string;
  frames: number;
  totalMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  fullBytes: number;
  deltaEvenBytes: number;
  deltaOddBytes: number;
  avgDeltaBytes: number;
  projectedOutboundBytes8Clients: number;
  winners: string[];
  endedAtTick: number;
}

function benchEngine(label: string, humanCount: number, aiCount: number, seed: number): EngineBench {
  const layout: RoundLayout = buildRoundLayout(seed);
  const seats = makeSeats(humanCount, aiCount);
  const match = new Match({ roomId: 'PERF', matchId: 'm_PERF_1', seed, layout, seats });
  const acks: Record<string, number> = Object.fromEntries(seats.map((s) => [s.playerId, 0]));
  const full = match.buildFull(
    { playerId: seats[0].playerId, reconnectToken: 'perf', hostId: seats[0].playerId, spectator: false, lastProcessedSeq: 0 },
    acks,
  );
  const fullBytes = Buffer.byteLength(JSON.stringify(full));
  const samples: number[] = [];
  let deltaEvenBytes = 0;
  let deltaOddBytes = 0;
  let totalDeltaBytes = 0;
  let deltaCount = 0;
  const seqs = seats.map(() => 0);
  for (let f = 0; f < 2400; f++) {
    const inputs: Record<string, { moveX: number; moveZ: number }> = {};
    for (let i = 0; i < humanCount; i++) {
      // 稳定游走：所有玩家持续移动并周期性停手
      if (f % 120 > 20) {
        const a = f * 0.07 + i * 1.7;
        inputs[`h${i + 1}`] = { moveX: Math.sin(a), moveZ: Math.cos(a * 1.13) };
        seqs[i] += 1;
      }
    }
    const t0 = performance.now();
    const step: StepOutput = match.stepFrame(f, inputs);
    const includeDynamic = f % 2 === 0 || !!step.goldPreview || !!step.goldActiveChanged || step.ended;
    const delta = match.buildDelta(step, f - 1, acks, includeDynamic);
    const json = JSON.stringify(delta);
    const bytes = Buffer.byteLength(json);
    samples.push(performance.now() - t0);
    totalDeltaBytes += bytes;
    deltaCount += 1;
    if (f === 100) deltaEvenBytes = bytes;
    if (f === 101) deltaOddBytes = bytes;
  }
  samples.sort((a, b) => a - b);
  const pick = (p: number) => samples[Math.min(samples.length - 1, Math.floor(samples.length * p))];
  const totalMs = samples.reduce((a, b) => a + b, 0);
  const result = match.result!;
  return {
    label,
    frames: deltaCount,
    totalMs: +totalMs.toFixed(1),
    meanMs: +(totalMs / deltaCount).toFixed(4),
    p50Ms: +pick(0.5).toFixed(4),
    p95Ms: +pick(0.95).toFixed(4),
    p99Ms: +pick(0.99).toFixed(4),
    maxMs: +samples[samples.length - 1].toFixed(4),
    fullBytes,
    deltaEvenBytes,
    deltaOddBytes,
    avgDeltaBytes: Math.round(totalDeltaBytes / deltaCount),
    // 简化估算：每帧差量发给全部 8 个连接（8 真人围观/参与），加每连接一份初始全量
    projectedOutboundBytes8Clients: totalDeltaBytes * 8 + fullBytes * 8,
    winners: [...result.winners],
    endedAtTick: result.endedAtTick,
  };
}

async function openEightHumanRoom(h: Awaited<ReturnType<typeof createHarness>>): Promise<TestClient[]> {
  const host = await h.connect();
  host.send({ type: 'createRoom', name: '玩家1' });
  await host.waitFor((m) => m.type === 'welcome');
  const clients = [host];
  for (let i = 2; i <= 8; i++) {
    const c = await h.connect();
    c.send({ type: 'joinRoom', code: host.roomId!, name: `玩家${i}` });
    await c.waitFor((m) => m.type === 'welcome');
    clients.push(c);
  }
  await host.waitFor((m) => m.type === 'roomState' && m.members.length === 8);
  for (const c of clients) c.send({ type: 'ready', roomId: c.roomId!, ready: true });
  await host.waitFor((m) => m.type === 'roomState' && m.members.length === 8 && m.members.every((x) => x.ready));
  host.send({ type: 'start', roomId: host.roomId! });
  await host.waitFor((m) => m.type === 'roomState' && m.phase === 'countdown');
  h.clock.advance(3000);
  for (const c of clients) await c.waitFor((m) => m.type === 'full');
  await flush();
  return clients;
}

async function main(): Promise<void> {
  console.log('== A. 引擎单帧耗时 / 差量大小（完整 2400 帧，默认城市布局）==');
  const bench8 = benchEngine('8 真人席', 8, 0, 12345);
  const benchAI = benchEngine('2 真人 + 6 AI 补位', 2, 6, 12345);
  for (const b of [bench8, benchAI]) {
    console.log(JSON.stringify(b, null, 2));
  }

  console.log('\n== B. 真实 WS 满房（8 真人连接）端到端推进 2400 帧 ==');
  const h = await createHarness({
    clock: new ManualClock(),
    random: mulberry32(0xbe7c4),
    randomBytes: deterministicBytes(21),
  });
  try {
    const tStart = performance.now();
    const clients = await openEightHumanRoom(h);
    const room = h.server.getRoom(clients[0].roomId!)!;
    const fullBytes = Buffer.byteLength(JSON.stringify(clients[0].full));
    // 每人周期性移动（模拟真实 20Hz 输入的一部分）
    const seqs = clients.map(() => 0);
    const inputsTotal = 8;
    let framesDone = 0;
    const chunk = 16;
    let loopGuard = 0;
    while (room.phase === 'playing' && loopGuard++ < 300) {
      if (framesDone % 60 === 0) {
        for (let i = 0; i < inputsTotal; i++) {
          const c = clients[i];
          seqs[i] += 1;
          c.send({
            type: 'input',
            roomId: room.code,
            matchId: room.match!.matchId,
            seq: seqs[i],
            moveX: Math.sin(framesDone * 0.05 + i),
            moveZ: Math.cos(framesDone * 0.041 + i * 2),
          });
        }
        await flush(2);
      }
      const left = 2400 - framesDone;
      const n = Math.min(chunk, left);
      await advanceDrained(h, n, n);
      framesDone += n;
    }
    for (const c of clients) await c.waitFor((m) => m.type === 'result', 6000);
    await flush();
    const wallMs = performance.now() - tStart;
    const perClientBytes = clients.map((c) => c.bytesReceived);
    const serverBytes = [...h.server.connections].reduce((a, c) => a + c.bytesSent, 0);
    const deltas = clients[0].deltas.length;
    const sampleEven = Buffer.byteLength(JSON.stringify(clients[0].deltas[0]));
    const sampleOdd = Buffer.byteLength(JSON.stringify(clients[0].deltas[1]));
    const result = room.lastResult!;
    console.log(
      JSON.stringify(
        {
          seats: room.match!.seats.length,
          humans: 8,
          frames: framesDone,
          endedAtTick: result.endedAtTick,
          winners: result.winners,
          wallMs: Math.round(wallMs),
          deltasPerClient: deltas,
          fullBytes,
          sampleDeltaEvenBytes: sampleEven,
          sampleDeltaOddBytes: sampleOdd,
          avgBytesPerClient: Math.round(perClientBytes.reduce((a, b) => a + b, 0) / 8),
          perClientBytes,
          roomOutboundBytesServerCounter: serverBytes,
          roomOutboundBytesClientsCounter: perClientBytes.reduce((a, b) => a + b, 0),
          avgKbpsPerClient: +((perClientBytes.reduce((a, b) => a + b, 0) / 8 / 120) * 8 / 1000).toFixed(1),
          avgRoomMbps: +((perClientBytes.reduce((a, b) => a + b, 0) / 120 / 1e6) * 8).toFixed(2),
          viewMismatches: clients.map((c) => c.viewMismatches),
          flushChunkFrames: chunk,
          tickMs: TICK_MS,
        },
        null,
        2,
      ),
    );
  } finally {
    await h.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
