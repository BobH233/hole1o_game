// 独立可重复验收脚本（非 test 后缀，不参与自动测试）：
// 真实 GameServer + 真实 WS 客户端 + 手动时钟 + 真实地图/规则 + 临时记录目录 + 随机端口。
// 覆盖：
//  - 2/4/8 真人席各完整 2400 帧对局（合法移动输入驱动真实吞食、重建、互吞、小游戏与结算）；
//  - 2 人局中途断线重连、原房 rematch 再来一局；
//  - 全体主动退出（abandoned）、停服（shutdown）；
//  - 逐文件解压核对隐私/席位/排名/计分/吞食/互吞/重建/小游戏与采样数据不漏不重；
//  - 真实 CLI `--dir <临时目录> --json` 摘要核对；
//  - HTTP 不可下载对局记录；
//  - 输出脚本样本的体积与千局占用估计。
//
// 运行（server 目录）：
//   cd server && node --import tsx test/balance-live.mjs
// 不访问实际服务、不使用 19246、不写默认目录；所有数据在系统临时目录，结束时清理。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  COUNTDOWN_MS,
  EAT_RATIO,
  FRAME_COUNT,
  LAST_FRAME,
  OPPONENT_EAT_SCORE,
  PROTOCOL_VERSION,
} from '../../shared/protocol.ts';
import {
  isRebuildDef,
  isTowerRebuildDef,
  mpMaxRebuildCycles,
  mpRebuildActiveCap,
  mpRebuildMaxPerCheck,
  mpRebuildTowerActiveCap,
  rebuildSourceIdOf,
} from '../../src/game/sim/rebuilding.ts';
import { buildRoundLayout } from '../src/layout.ts';
import { createHarness, flush, waitUntil } from './helpers.ts';

const __filename = fileURLToPath(import.meta.url);
const TEST_DIR = path.dirname(__filename);
const SERVER_DIR = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(SERVER_DIR, '..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');

const TOP_LEVEL_KEYS = [
  'v',
  'startedAt',
  'reason',
  'ticks',
  'hz',
  'seed',
  'rules',
  'seats',
  'seatNames',
  'samples',
  'kills',
  'respawns',
  'games',
  'spawns',
  'seatEvents',
  'pickups',
  'penalties',
  'eatPhases',
  'rebuildEvents',
  'rebuildSummary',
  'worldSamples',
].sort();

const REASON_TEXT = { finished: '正常完赛', abandoned: '全员退出中断', shutdown: '停服中断' };

// ---------------------------------------------------------------------------
// 基础文件/隐私辅助
// ---------------------------------------------------------------------------

function listFilesRecursive(root, suffix = null) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (suffix === null || entry.name.endsWith(suffix))) out.push(full);
    }
  };
  walk(root);
  out.sort();
  return out;
}

function listGzFiles(root) {
  return listFilesRecursive(root, '.json.gz');
}

async function waitForFileCount(root, minCount, timeoutMs = 8000) {
  const started = Date.now();
  for (;;) {
    const files = listGzFiles(root);
    if (files.length >= minCount) return files;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待记录文件超时：期望至少 ${minCount} 个，实际 ${files.length} 个`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function readRecordFile(file) {
  const compressed = await fsp.readFile(file);
  const uncompressed = zlib.gunzipSync(compressed);
  const text = uncompressed.toString('utf8');
  const record = JSON.parse(text);
  return { file, compressedBytes: compressed.length, uncompressedBytes: uncompressed.length, text, record };
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function addSecret(secrets, value, label) {
  if (typeof value !== 'string' || value.length === 0) return;
  if (!secrets.has(value)) secrets.set(value, label);
}

function registerRoomSecrets(secrets, roomId, clients, names) {
  addSecret(secrets, roomId, 'roomId');
  for (const name of names) addSecret(secrets, name, '昵称');
  for (const c of clients) {
    addSecret(secrets, c.roomId, 'roomId');
    addSecret(secrets, c.playerId, 'playerId');
    addSecret(secrets, c.token, 'token');
    const welcome = c.welcome;
    if (welcome) {
      addSecret(secrets, welcome.roomId, 'roomId');
      addSecret(secrets, welcome.playerId, 'playerId');
      addSecret(secrets, welcome.reconnectToken, 'token');
      addSecret(secrets, welcome.hostId, 'playerId');
    }
    const full = c.full;
    if (full) {
      addSecret(secrets, full.roomId, 'roomId');
      addSecret(secrets, full.matchId, 'matchId');
      addSecret(secrets, full.you?.playerId, 'playerId');
      addSecret(secrets, full.you?.reconnectToken, 'token');
      addSecret(secrets, full.you?.hostId, 'playerId');
      for (const s of full.seats ?? []) {
        addSecret(secrets, s.playerId, 'playerId');
        addSecret(secrets, s.name, '昵称');
      }
    }
    const state = c.roomState;
    if (state) {
      for (const m of state.members ?? []) {
        addSecret(secrets, m.playerId, 'playerId');
        addSecret(secrets, m.name, '昵称');
      }
    }
  }
}

function registerMatchSecrets(secrets, match) {
  addSecret(secrets, match.roomId, 'roomId');
  addSecret(secrets, match.matchId, 'matchId');
  for (const s of match.seats) {
    addSecret(secrets, s.playerId, 'playerId');
    addSecret(secrets, s.name, '昵称');
  }
}

function assertRecordPrivacy(loaded, secrets, dir) {
  const { file, text, record } = loaded;
  const rel = path.relative(dir, file).split(path.sep).join('/');
  assert.match(rel, /^\d{4}-\d{2}-\d{2}\/\d+-[A-Za-z0-9_-]{8}\.json\.gz$/, `文件名格式异常: ${rel}`);
  assert.deepEqual(Object.keys(record).sort(), TOP_LEVEL_KEYS, '顶层字段必须严格符合白名单');
  const seatNames = record.seatNames;
  assert.ok(Array.isArray(seatNames), 'seatNames 必须是顶层字符串数组');
  assert.equal(seatNames.length, record.seats.length, 'seatNames 必须每席恰好一项');
  assert.ok(
    seatNames.every((name) => typeof name === 'string' && name.length > 0),
    'seatNames 每项必须是非空字符串',
  );
  // 只精确放行顶层 seatNames 的昵称字符串；其余字符串仍只允许 reason/Gxx。
  const withoutSeatNames = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== 'seatNames'),
  );
  for (const s of collectStrings(withoutSeatNames)) {
    assert.match(s, /^(finished|abandoned|shutdown|G\d{2})$/, `seatNames 之外出现白名单之外的字符串值`);
  }
  const bodyWithoutSeatNames = JSON.stringify(withoutSeatNames);
  for (const [secret, label] of secrets) {
    if (label === '昵称') {
      assert.equal(
        bodyWithoutSeatNames.includes(secret),
        false,
        `记录 seatNames 之外泄露${label}`,
      );
    } else {
      assert.equal(text.includes(secret), false, `记录正文泄露${label}`);
    }
    assert.equal(path.basename(file).includes(secret), false, `记录文件名泄露${label}`);
    assert.equal(rel.includes(secret), false, `记录路径泄露${label}`);
  }
}

async function assertRecordFileModes(loaded, dir) {
  for (const item of loaded) {
    const st = await fsp.stat(item.file);
    assert.equal(st.mode & 0o777, 0o600, `记录文件权限应为 600: ${path.basename(item.file)}`);
    const dayStat = await fsp.stat(path.dirname(item.file));
    assert.equal(dayStat.mode & 0o777, 0o700, '日期目录权限应为 700');
  }
  const rootStat = await fsp.stat(dir);
  assert.equal(rootStat.mode & 0o777, 0o700, '记录根目录权限应为 700');
}

// ---------------------------------------------------------------------------
// 房间 / 对局辅助
// ---------------------------------------------------------------------------

let nameCounter = 0;
function uniqueNames(count, prefix = '隐测') {
  const out = [];
  for (let i = 0; i < count; i++) {
    // 保持 <=16 字符且互不相同，不包含任何会出现在记录白名单中的格式。
    out.push(`${prefix}${nameCounter++}甲${i}乙`);
  }
  return out;
}

async function openRoom(h, names, secrets) {
  const host = await h.connect();
  host.send({ type: 'createRoom', name: names[0] });
  await host.waitFor((m) => m.type === 'welcome');
  const code = host.roomId;
  const clients = [host];
  for (let i = 1; i < names.length; i++) {
    const c = await h.connect();
    c.send({ type: 'joinRoom', code, name: names[i] });
    await c.waitFor((m) => m.type === 'welcome');
    clients.push(c);
  }
  for (const c of clients) {
    await c.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members.length === names.length,
    );
  }
  await flush();
  registerRoomSecrets(secrets, code, clients, names);
  return { code, host, clients };
}

async function readyAll(h, code, clients) {
  for (const c of clients) c.send({ type: 'ready', roomId: code, ready: true });
  for (const c of clients) {
    await c.waitFor(
      (m) =>
        m.type === 'roomState' &&
        m.roomId === code &&
        m.members.length === clients.length &&
        m.members.every((member) => member.ready),
    );
  }
  await flush();
}

async function startMatch(h, code, clients, secrets) {
  await readyAll(h, code, clients);
  const host = clients[0];
  const prevFullMatch = clients.map((c) => c.full?.matchId ?? null);
  const fullWaits = clients.map((c, i) =>
    c.waitForNew((m) => m.type === 'full' && (prevFullMatch[i] === null || m.matchId !== prevFullMatch[i]), 8000),
  );
  const countdownWait = host.waitForNew((m) => m.type === 'roomState' && m.phase === 'countdown', 8000);
  host.send({ type: 'start', roomId: code });
  await countdownWait;
  h.clock.advance(COUNTDOWN_MS);
  await Promise.all(fullWaits);
  await flush();
  const room = h.server.getRoom(code);
  assert.ok(room && room.match, '开局后应存在房间与对局');
  const match = room.match;
  registerMatchSecrets(secrets, match);
  for (const c of clients) {
    assert.equal(c.full?.matchId, match.matchId, '客户端收到当前局 full');
    addSecret(secrets, c.full.matchId, 'matchId');
    addSecret(secrets, c.full.you?.reconnectToken, 'token');
    addSecret(secrets, c.full.you?.playerId, 'playerId');
  }
  const hostFullSeats = clients[0].full?.seats;
  assert.ok(Array.isArray(hostFullSeats) && hostFullSeats.length === match.seats.length, 'full 应含全部席位');
  const seatNames = [...hostFullSeats].sort((a, b) => a.seat - b.seat).map((s) => s.name);
  return { room, match, seatNames };
}

async function rematchToLobby(h, code, host, clients, oldMatchId) {
  const lobbyWaits = clients.map((c) =>
    c.waitForNew((m) => m.type === 'roomState' && m.phase === 'lobby', 8000),
  );
  host.send({ type: 'rematch', roomId: code, matchId: oldMatchId });
  await Promise.all(lobbyWaits);
  await flush();
}

// ---------------------------------------------------------------------------
// 合法移动输入控制器（仅发送 WS input；所有状态变化由真实服务端规则执行）
// ---------------------------------------------------------------------------

function createBotState(match) {
  return {
    hunterIdx: 0,
    preyIdx: match.seats.length - 1,
    preyCapped: false,
    hunt: false,
    killSeen: false,
    firstKillTick: null,
  };
}

function updateBotState(match, state, nextFrame) {
  const totalKills = match.seats.reduce((acc, s) => acc + s.opponentsEaten, 0);
  if (!state.killSeen && totalKills > 0) {
    state.killSeen = true;
    state.firstKillTick = match.tick;
  }
  const hunter = match.seats[state.hunterIdx];
  const prey = match.seats[state.preyIdx];
  if (state.killSeen || nextFrame >= 1500) {
    state.preyCapped = false;
    state.hunt = false;
  } else if (!state.hunt && hunter && prey && hunter.alive && prey.alive && hunter.r >= prey.r * 1.25 + 1e-6) {
    state.hunt = true;
  }
}

function directionTo(s, x, z) {
  const dx = x - s.x;
  const dz = z - s.z;
  const len = Math.hypot(dx, dz);
  if (!(len > 1e-9)) return null;
  return { moveX: dx / len, moveZ: dz / len };
}

/**
 * 返回 Map<seatIndex, {moveX,moveZ}>，只针对仍有在线客户端的存活席位。
 * 策略与真实地图：优先吞食可吞物（可吞重建物加权）；让末尾席位临时停在半径 2 左右，
 * 0 号席位长到足够大后互吞；之后释放全员继续成长/吞重建物，并主动走到自然出现的小游戏标记。
 */
function planBotInputs({ match, layout, party, now, probeId, seatClients, state, nextFrame }) {
  updateBotState(match, state, nextFrame);
  const hunterIdx = state.hunterIdx;
  const preyIdx = state.preyIdx;
  const hunter = match.seats[hunterIdx];
  const prey = match.seats[preyIdx];

  let marker = null;
  if (party) {
    try {
      const view = party.view(probeId, now);
      marker = view.markers.find((m) => m.kind === 'game') ?? null;
    } catch {
      marker = null;
    }
  }
  let markerSeat = -1;
  if (marker && !state.hunt) {
    let bestDist = Infinity;
    for (const s of match.seats) {
      if (!s.alive || !seatClients.has(s.index)) continue;
      const capWaiting = s.index === preyIdx && !state.killSeen && nextFrame < 1500 && s.r >= 2.0;
      if (capWaiting) continue;
      const d = Math.hypot(marker.x - s.x, marker.z - s.z);
      if (d < bestDist) {
        bestDist = d;
        markerSeat = s.index;
      }
    }
    if (markerSeat < 0) {
      for (const s of match.seats) {
        if (s.alive && seatClients.has(s.index)) {
          markerSeat = s.index;
          break;
        }
      }
    }
  }

  const inputs = new Map();
  for (const s of match.seats) {
    if (!s.alive || !seatClients.has(s.index)) continue;
    const entry = seatClients.get(s.index);
    if (!entry || entry.client.closed) continue;

    const isPrey = s.index === preyIdx && !state.killSeen && nextFrame < 1500;
    if (isPrey && s.r >= 2.0) {
      state.preyCapped = true;
      inputs.set(s.index, { moveX: 0, moveZ: 0 });
      continue;
    }
    if (state.hunt && s.index === hunterIdx && prey && prey.alive) {
      const dir = directionTo(s, prey.x, prey.z);
      if (dir) inputs.set(s.index, dir);
      continue;
    }
    if (state.hunt && s.index === preyIdx) {
      inputs.set(s.index, { moveX: 0, moveZ: 0 });
      continue;
    }
    if (marker && s.index === markerSeat) {
      const dir = directionTo(s, marker.x, marker.z);
      if (dir) inputs.set(s.index, dir);
      continue;
    }

    let tx = null;
    let tz = null;
    let bestCost = Infinity;
    for (const def of layout.entities) {
      const st = match.entities[def.id];
      if (!st?.active) continue;
      if (def.kind === 'gold' && !match.goldActive) continue;
      if (def.size > s.r * EAT_RATIO + 1e-9) continue;
      const d = Math.hypot(st.x - s.x, st.z - s.z);
      let cost = d;
      if (isRebuildDef(def)) cost -= 60;
      if (cost < bestCost) {
        bestCost = cost;
        tx = st.x;
        tz = st.z;
      }
    }
    if (nextFrame >= 1400 && !state.hunt) {
      for (const o of match.seats) {
        if (o === s || !o.alive) continue;
        if (s.r < o.r * 1.25 + 1e-9) continue;
        const d = Math.hypot(o.x - s.x, o.z - s.z);
        const cost = d + 25;
        if (cost < bestCost) {
          bestCost = cost;
          tx = o.x;
          tz = o.z;
        }
      }
    }
    if (tx !== null) {
      const dir = directionTo(s, tx, tz);
      if (dir) inputs.set(s.index, dir);
    }
  }
  return inputs;
}

function sendSeatInputs(seatClients, seatInputs) {
  for (const [seatIndex, input] of seatInputs) {
    const entry = seatClients.get(seatIndex);
    if (!entry || entry.client.closed) continue;
    entry.seq += 1;
    entry.client.send({
      type: 'input',
      roomId: entry.roomId,
      matchId: entry.matchId,
      seq: entry.seq,
      moveX: input.moveX,
      moveZ: input.moveZ,
    });
  }
}

// ---------------------------------------------------------------------------
// 从真实客户端收到的 delta 还原独立核对数据
// ---------------------------------------------------------------------------

function collectObserved(hostClient, match) {
  const seatOf = new Map(match.seats.map((s) => [s.playerId, s.index]));
  const rebuildDefs = new Map(match.layout.entities.filter((d) => isRebuildDef(d)).map((d) => [d.id, d]));
  const lotByRebuildId = new Map();
  const lotBySourceId = new Map();
  let nextLot = 0;
  for (const def of match.layout.entities) {
    if (!isRebuildDef(def)) continue;
    const lot = nextLot++;
    lotByRebuildId.set(def.id, lot);
    const sourceId = rebuildSourceIdOf(def);
    if (sourceId !== null) lotBySourceId.set(sourceId, lot);
  }
  const lotOf = (entityId) => lotByRebuildId.get(entityId) ?? lotBySourceId.get(entityId) ?? -1;
  const observed = {
    eats: [],
    kills: [],
    respawns: [],
    rebuildEvents: [],
    rebuildSpawns: [],
    sourceEatenIds: new Set(),
    activeRebuildIds: new Set(),
    rebuildSlots: match.layout.entities.filter((d) => isRebuildDef(d)).length,
    rebuildTerraceSlots: match.layout.entities.filter((d) => isRebuildDef(d) && !isTowerRebuildDef(d)).length,
    rebuildTowerSlots: match.layout.entities.filter((d) => isRebuildDef(d) && isTowerRebuildDef(d)).length,
  };
  for (const msg of hostClient.messages) {
    if (msg.type !== 'delta' || msg.matchId !== match.matchId) continue;
    for (const ev of msg.events) {
      const tick = typeof ev.tick === 'number' ? ev.tick : msg.tick;
      if (ev.type === 'eat') {
        const seat = seatOf.get(ev.holeId);
        if (seat === undefined) continue;
        observed.eats.push({ tick, seat, entityId: ev.entityId, kind: ev.kind, points: ev.points });
        if (ev.entityId.startsWith('rebuild_')) {
          const def = rebuildDefs.get(ev.entityId);
          observed.rebuildEvents.push([tick, isTowerRebuildDef(def) ? 2 : 1, 3, seat, lotOf(ev.entityId)]);
        } else if (ev.kind === 'house' || ev.kind === 'building' || ev.kind === 'tall') {
          observed.rebuildEvents.push([tick, 0, 1, seat, lotOf(ev.entityId)]);
          observed.sourceEatenIds.add(ev.entityId);
        }
      } else if (ev.type === 'holeEat') {
        const eaterSeat = seatOf.get(ev.eaterId);
        const victimSeat = seatOf.get(ev.victimId);
        if (eaterSeat === undefined || victimSeat === undefined) continue;
        observed.kills.push({ tick, eaterSeat, victimSeat, points: ev.points });
      } else if (ev.type === 'holeRespawn') {
        const seat = seatOf.get(ev.holeId);
        if (seat === undefined) continue;
        observed.respawns.push({ tick, seat, shieldUntil: ev.shieldUntil });
      }
    }
    for (const ent of msg.entities ?? []) {
      if (!ent.id.startsWith('rebuild_')) continue;
      if (ent.active) {
        observed.activeRebuildIds.add(ent.id);
        const def = rebuildDefs.get(ent.id);
        observed.rebuildSpawns.push({ tick: msg.tick, id: ent.id });
        observed.rebuildEvents.push([msg.tick, isTowerRebuildDef(def) ? 2 : 1, 2, -1, lotOf(ent.id)]);
      } else {
        observed.activeRebuildIds.delete(ent.id);
      }
    }
  }
  return observed;
}

function countObservedEats(observed, seatCount) {
  const res = Array.from({ length: seatCount }, () => ({
    small: 0,
    building: 0,
    buildingOriginal: 0,
    tower: 0,
    towerOriginal: 0,
    landmark: 0,
    gold: 0,
    rebuilt: 0,
  }));
  for (const ev of observed.eats) {
    const row = res[ev.seat];
    if (!row) continue;
    const isRebuild = ev.entityId.startsWith('rebuild_');
    if (ev.kind === 'gold') {
      row.gold += 1;
    } else if (ev.kind === 'house' || ev.kind === 'building') {
      row.building += 1;
      if (isRebuild) row.rebuilt += 1;
      else row.buildingOriginal += 1;
    } else if (ev.kind === 'tall') {
      row.tower += 1;
      if (isRebuild) row.rebuilt += 1;
      else row.towerOriginal += 1;
    } else if (ev.kind === 'landmark') {
      row.landmark += 1;
    } else {
      row.small += 1;
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// 真实 WS 整局驱动
// ---------------------------------------------------------------------------

async function playFullMatch(h, room, match, clients, secrets, options = {}) {
  const hostClient = clients[0];
  const seatClients = new Map();
  for (const c of clients) {
    const seat = match.seats.find((s) => s.playerId === c.playerId);
    assert.ok(seat, '客户端应绑定真实席位');
    seatClients.set(seat.index, { client: c, seq: 0, roomId: room.code, matchId: match.matchId });
  }
  const botState = createBotState(match);
  const nextFrameStart = () => match.tick + 1;

  let observedRounds = [];
  let activeRound = null;
  const answered = new Set();
  let reconnectDone = options.reconnectClientIndex === undefined;
  let reconnectPhase = 'none'; // none / offline / pending / done
  let reconnectMeta = null;
  let pendingReconnect = null;
  let loopGuard = 0;

  async function bindPendingReconnect() {
    if (!pendingReconnect) return;
    const pc = pendingReconnect.client;
    const fullSeat = pc.full?.you?.playerId;
    if (pc.full && pc.full.matchId === match.matchId && fullSeat === reconnectMeta.playerId) {
      assert.equal(pc.full.you.spectator, false, '窗口内重连恢复控制权');
      assert.equal(pc.full.you.reconnectToken, reconnectMeta.token, '重连保留原凭据');
      addSecret(secrets, pc.roomId, 'roomId');
      addSecret(secrets, pc.full.matchId, 'matchId');
      addSecret(secrets, pc.full.you.playerId, 'playerId');
      addSecret(secrets, pc.full.you.reconnectToken, 'token');
      seatClients.set(reconnectMeta.seatIndex, {
        client: pc,
        seq: 1,
        roomId: room.code,
        matchId: match.matchId,
      });
      if (options.reconnectClientIndex !== undefined) {
        clients[options.reconnectClientIndex] = pc;
      }
      reconnectMeta.newClientGotFull = true;
      reconnectMeta.newClientId = pc.playerId;
      pendingReconnect = null;
      reconnectPhase = 'done';
      reconnectDone = true;
    }
  }

  function finishActiveRoundIfNeeded() {
    if (!activeRound || room.party?.paused) return;
    observedRounds.push({
      id: activeRound.id,
      gameId: activeRound.gameId,
      pauseTick: activeRound.pauseTick,
      deltas: match.seats.map((s, i) => s.score - activeRound.beforeScores[i]),
      cancelled: activeRound.cancelled,
    });
    activeRound = null;
  }

  while (room.phase !== 'ended' && match.phase !== 'ended') {
    loopGuard += 1;
    assert.ok(loopGuard < 12000, '对局循环超时');

    await bindPendingReconnect();
    finishActiveRoundIfNeeded();

    // 覆盖重连：由非房主客户端在指定帧数后真实断开，再凭原 token 重连。
    if (!reconnectDone && reconnectPhase === 'none' && match.tick >= (options.reconnectAtTick ?? 900) && !room.party?.paused) {
      const targetClient = clients[options.reconnectClientIndex];
      const seat = match.seats.find((s) => s.playerId === targetClient.playerId);
      assert.ok(seat, '待重连客户端应绑定席位');
      const entry = seatClients.get(seat.index);
      assert.ok(entry, '待重连席位应有连接');
      reconnectMeta = {
        seatIndex: seat.index,
        playerId: targetClient.playerId,
        token: targetClient.token,
        roomId: room.code,
        matchId: match.matchId,
        oldClientClosed: false,
        newClientGotFull: false,
        newClientId: null,
      };
      seatClients.delete(seat.index);
      targetClient.ws.close();
      await waitUntil(() => {
        const human = h.server.getRoom(room.code)?.humans.find((m) => m.playerId === reconnectMeta.playerId);
        return !human || human.conn === null;
      }, 4000);
      reconnectMeta.oldClientClosed = true;
      reconnectPhase = 'offline';
      reconnectMeta.offlineStartTick = match.tick;
      reconnectMeta.reconnectAfterTick = match.tick + 60;
      continue;
    }
    if (reconnectPhase === 'offline' && !pendingReconnect && match.tick >= reconnectMeta.reconnectAfterTick) {
      const c = await h.connect();
      addSecret(secrets, c.roomId, 'roomId');
      c.send({
        type: 'reconnect',
        roomId: room.code,
        matchId: match.matchId,
        playerId: reconnectMeta.playerId,
        reconnectToken: reconnectMeta.token,
      });
      pendingReconnect = { client: c };
      reconnectPhase = 'pending';
      reconnectMeta.reconnectedRequestTick = match.tick;
    }

    if (room.party?.paused) {
      const now = h.clock.now();
      const party = room.party;
      let game = null;
      try {
        game = party.view(hostClient.playerId, now).game ?? null;
      } catch {
        game = null;
      }
      if (game && !activeRound) {
        activeRound = {
          id: game.id,
          gameId: game.game,
          pauseTick: match.tick,
          beforeScores: match.seats.map((s) => s.score),
          cancelled: false,
        };
      }
      if (game && activeRound && game.id === activeRound.id) {
        if (game.cancelled) activeRound.cancelled = true;
        if (now >= game.openMs && now < game.deadlineMs && game.game !== 'G01') {
          for (const seat of match.seats) {
            if (!seat.isHuman) continue;
            const entry = seatClients.get(seat.index);
            if (!entry || entry.client.closed) continue;
            const key = `${game.id}:${seat.playerId}`;
            if (answered.has(key)) continue;
            let choices = [];
            try {
              choices = party.view(seat.playerId, now).game?.question?.choices ?? [];
            } catch {
              choices = [];
            }
            if (choices.length === 0) continue;
            const choice = choices[seat.index % choices.length].id;
            entry.client.send({
              type: 'partyAction',
              protocolVersion: PROTOCOL_VERSION,
              roomId: room.code,
              matchId: match.matchId,
              action: { type: 'answer', id: game.id, choice },
            });
            answered.add(key);
          }
        }
      }
      await flush(2);
      h.clock.advance(50);
      await flush(1);
      finishActiveRoundIfNeeded();
      continue;
    }

    const nextFrame = nextFrameStart();
    const seatInputs = planBotInputs({
      match,
      layout: match.layout,
      party: room.party,
      now: h.clock.now(),
      probeId: hostClient.playerId,
      seatClients,
      state: botState,
      nextFrame,
    });
    sendSeatInputs(seatClients, seatInputs);
    await flush(2);
    h.clock.advance(50);
    await flush(1);
  }

  await bindPendingReconnect();
  finishActiveRoundIfNeeded();
  assert.equal(pendingReconnect, null, '结束时不应仍有未完成重连');
  assert.equal(activeRound, null, '结束时不应仍有未收口小游戏');

  const resultWait = hostClient.waitFor(
    (m) => m.type === 'result' && m.matchId === match.matchId,
    6000,
  );
  const resultMsg = await resultWait;
  for (const entry of seatClients.values()) {
    if (entry.client.closed) continue;
    await entry.client.waitFor((m) => m.type === 'result' && m.matchId === match.matchId, 6000);
  }
  await flush();
  const result = resultMsg.result;
  assert.equal(result.matchId, match.matchId);
  addSecret(secrets, result.matchId, 'matchId');
  for (const entry of result.ranking ?? []) {
    addSecret(secrets, entry.playerId, 'playerId');
    addSecret(secrets, entry.name, '昵称');
  }
  assert.equal(match.tick, LAST_FRAME, '完整对局应恰好完成 2400 帧');
  assert.equal(result.endedAtTick, LAST_FRAME);
  assert.equal(result.durationFrames, FRAME_COUNT);
  assert.ok(observedRounds.length >= 1, '完整对局应真实触发并结算至少一次小游戏');
  assert.equal(botState.killSeen, true, '完整对局应发生真实互吞');
  assert.equal(botState.firstKillTick !== null, true);

  const observed = collectObserved(hostClient, match);
  assert.ok(observed.kills.length >= 1, '应观测到 holeEat 事件');
  assert.ok(observed.eats.some((e) => e.entityId.startsWith('rebuild_')), '应观测到吞食重建物');
  if (options.reconnectClientIndex !== undefined) {
    assert.ok(reconnectMeta && reconnectMeta.oldClientClosed && reconnectMeta.newClientGotFull, '重连流程应完成');
    assert.equal(reconnectMeta.newClientId, reconnectMeta.playerId, '重连后仍是同一玩家');
    reconnectMeta.newClientFullSnapshot = true;
  }
  return { result, observed, rounds: observedRounds, reconnectInfo: reconnectMeta, botState };
}

async function drivePartialFrames(h, room, match, clients, frames) {
  const hostClient = clients[0];
  const seatClients = new Map();
  for (const c of clients) {
    const seat = match.seats.find((s) => s.playerId === c.playerId);
    assert.ok(seat);
    seatClients.set(seat.index, { client: c, seq: 0, roomId: room.code, matchId: match.matchId });
  }
  const botState = createBotState(match);
  for (let i = 0; i < frames && room.phase === 'playing'; i++) {
    assert.equal(room.party?.paused ?? false, false, '短局阶段不应进入小游戏暂停');
    const nextFrame = match.tick + 1;
    const seatInputs = planBotInputs({
      match,
      layout: match.layout,
      party: room.party,
      now: h.clock.now(),
      probeId: hostClient.playerId,
      seatClients,
      state: botState,
      nextFrame,
    });
    sendSeatInputs(seatClients, seatInputs);
    await flush(2);
    h.clock.advance(50);
    await flush(1);
  }
  return { hostClient, observed: collectObserved(hostClient, match), botState };
}

// ---------------------------------------------------------------------------
// 记录校验
// ---------------------------------------------------------------------------

function approxEqual(actual, expected, message) {
  if (actual === null && expected === null) return;
  assert.ok(actual !== null && expected !== null, `${message}: null 不匹配`);
  assert.ok(Math.abs(actual - expected) <= 1e-9, `${message}: ${actual} != ${expected}`);
}

function summarizeNumbers(values) {
  if (values.length === 0) return { n: 0, mean: null, min: null, p50: null, p90: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (p) => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    mean: sum / sorted.length,
    min: sorted[0],
    p50: quantile(0.5),
    p90: quantile(0.9),
    max: sorted[sorted.length - 1],
  };
}

function summarizeSizes(values) {
  if (values.length === 0) return { n: 0, total: 0, mean: null, min: null, max: null };
  let total = 0;
  let min = Infinity;
  let max = 0;
  for (const v of values) {
    total += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { n: values.length, total, mean: total / values.length, min, max };
}

function measureSeatNamesOverhead(record) {
  // 同一份修后真实记录对象：只去掉顶层 seatNames，其余键顺序/内容完全一致，使用相同 JSON 与 gzip 设置。
  const withoutSeatNames = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== 'seatNames'),
  );
  const withBuf = Buffer.from(JSON.stringify(record), 'utf8');
  const withoutBuf = Buffer.from(JSON.stringify(withoutSeatNames), 'utf8');
  const withGz = zlib.gzipSync(withBuf);
  const withoutGz = zlib.gzipSync(withoutBuf);
  return {
    uncompressedWith: withBuf.length,
    uncompressedWithout: withoutBuf.length,
    addedUncompressed: withBuf.length - withoutBuf.length,
    compressedWith: withGz.length,
    compressedWithout: withoutGz.length,
    addedCompressed: withGz.length - withoutGz.length,
  };
}

function verifySampleRows(record, expectedFinished) {
  const n = record.seats.length;
  const ticks = record.ticks;
  const seen = new Set();
  for (const row of record.samples) {
    assert.ok(Array.isArray(row) && row.length >= 16, 'sample 行结构异常');
    const tick = row[0];
    const seat = row[1];
    assert.ok(Number.isInteger(tick) && tick >= 0 && tick < ticks, 'sample tick 越界');
    assert.ok(Number.isInteger(seat) && seat >= 0 && seat < n, 'sample seat 越界');
    const key = `${tick}:${seat}`;
    assert.equal(seen.has(key), false, `sample 重复 tick=${tick} seat=${seat}`);
    seen.add(key);
  }
  const expectedTicks = [];
  if (expectedFinished) {
    for (let completed = 40; completed <= FRAME_COUNT; completed += 40) expectedTicks.push(completed - 1);
  } else {
    for (let completed = 40; completed <= ticks; completed += 40) expectedTicks.push(completed - 1);
    if (!expectedTicks.includes(ticks - 1)) expectedTicks.push(ticks - 1);
  }
  assert.equal(seen.size, expectedTicks.length * n, '采样数量/席位不重不漏');
  for (const t of expectedTicks) {
    for (let s = 0; s < n; s++) assert.equal(seen.has(`${t}:${s}`), true, `缺少 sample tick=${t} seat=${s}`);
  }
  assert.deepEqual(record.worldSamples.map((r) => r[0]), expectedTicks, 'worldSamples tick 不重不漏');
  for (const r of record.worldSamples) {
    assert.ok(
      Array.isArray(r) && r.length === 6,
      `worldSamples 行结构异常: tick=${r?.[0]} len=${r?.length}`,
    );
  }
  const lastTick = Math.max(0, ticks - 1);
  const finalSampleBySeat = new Map();
  for (const row of record.samples) if (row[0] === lastTick) finalSampleBySeat.set(row[1], row);
  for (const s of record.seats) {
    const row = finalSampleBySeat.get(s.seat);
    assert.ok(row, `缺少最终采样 seat=${s.seat}`);
    assert.equal(row[5], s.score, '末样本分数等于记录席位分数');
    assert.equal(row[8], s.kills, '末样本 kills');
    assert.equal(row[9], s.deaths, '末样本 deaths');
    assert.equal(row[10], s.buildingEats, '末样本 buildingEats');
    assert.equal(row[11], s.towerEats, '末样本 towerEats');
    assert.equal(row[12], s.landmarkEats, '末样本 landmarkEats');
    assert.equal(row[13], s.smallEats, '末样本 smallEats');
    assert.equal(row[14], s.goldCrates, '末样本 goldCrates');
    assert.equal(row[15], s.rebuiltEats, '末样本 rebuiltEats');
  }
  // 采样 flags：确认发生断线的记录在离线窗口内确实有 bit2 采样。
  return seen;
}

function verifyRecordBasics(record, loaded, expected) {
  assert.equal(record.v, 1);
  assert.equal(record.reason, expected.reason);
  assert.equal(record.ticks, expected.ticks);
  assert.equal(record.hz, 20);
  assert.equal(record.seed, expected.seed);
  assert.ok(Number.isInteger(record.startedAt) && record.startedAt > 1_600_000_000_000);
  assert.equal(record.seats.length, expected.seatCount);
  assert.deepEqual(record.seats.map((s) => s.seat), Array.from({ length: expected.seatCount }, (_, i) => i));
  assert.deepEqual(record.seatNames, expected.seatNames, 'seatNames 按 seat.index 映射开局 full 展示昵称');
  assert.equal(record.seats.every((s) => s.human === true), true, '本脚本所有席位均为真实真人');
  assert.equal(loaded.compressedBytes > 0, true);
  assert.ok(loaded.uncompressedBytes >= loaded.compressedBytes, 'JSON 压缩后应小于未压缩字节');
}

function verifyRecordVsObserved(record, observed, result, expectedReason) {
  const n = record.seats.length;
  const eatStats = countObservedEats(observed, n);

  // 击杀/复活事件数组与逐席计数。
  const observedKillRows = observed.kills.map((k) => [k.tick, k.eaterSeat, k.victimSeat]);
  const recordKillRows = record.kills.map((row) => row.slice(0, 3));
  assert.deepEqual(recordKillRows, observedKillRows, 'kills 事件不漏不重且顺序一致');
  for (const row of record.kills) {
    assert.ok(row.length >= 5 && row.slice(3).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0));
  }
  const observedRespawnRows = observed.respawns.map((r) => [r.tick, r.seat, Math.round(r.shieldUntil)]);
  const recordRespawnRows = record.respawns.map((row) => [row[0], row[1], row[2]]);
  assert.deepEqual(recordRespawnRows, observedRespawnRows, 'respawns 事件不漏不重');

  for (let i = 0; i < n; i++) {
    const seat = record.seats[i];
    const kills = observed.kills.filter((k) => k.eaterSeat === i).length;
    const deaths = observed.kills.filter((k) => k.victimSeat === i).length;
    const respawnCount = observed.respawns.filter((r) => r.seat === i).length;
    assert.equal(seat.kills, kills, `seat ${i} kills`);
    assert.equal(seat.deaths, deaths, `seat ${i} deaths`);
    assert.equal(seat.buildingEats, eatStats[i].building, `seat ${i} buildingEats`);
    assert.equal(seat.towerEats, eatStats[i].tower, `seat ${i} towerEats`);
    assert.equal(seat.landmarkEats, eatStats[i].landmark, `seat ${i} landmarkEats`);
    assert.equal(seat.smallEats, eatStats[i].small, `seat ${i} smallEats`);
    assert.equal(seat.goldCrates, eatStats[i].gold, `seat ${i} goldCrates`);
    assert.equal(seat.rebuiltEats, eatStats[i].rebuilt, `seat ${i} rebuiltEats`);
    assert.equal(seat.respawnCount, respawnCount, `seat ${i} respawnCount`);
    if (result) {
      const rankEntry = result.ranking.find((r) => r.seat === i);
      assert.ok(rankEntry, `结果包含 seat ${i}`);
      assert.equal(seat.score, rankEntry.score, `seat ${i} 终局分数等于 result`);
      assert.equal(seat.rank, rankEntry.rank, `seat ${i} 排名等于 result`);
      assert.equal(seat.kills, rankEntry.opponentsEaten, `seat ${i} 互吞数与 result 一致`);
    } else {
      assert.equal(seat.rank, null, '中断局 rank 必须为 null');
    }
  }
  if (result) {
    for (const entry of result.ranking) {
      const seat = record.seats.find((s) => s.seat === entry.seat);
      assert.equal(seat.score, entry.score);
      assert.equal(seat.rank, entry.rank);
    }
    const expectedWinners = new Set(result.winners);
    for (const entry of result.ranking) {
      assert.equal(entry.champion, expectedWinners.has(entry.playerId));
    }
  }

  // 重建事件与重建摘要可核对。
  assert.deepEqual(record.rebuildEvents, observed.rebuildEvents, 'rebuildEvents 事件不漏不重且顺序一致');
  for (const row of record.rebuildEvents) {
    assert.ok(Array.isArray(row) && row.length === 5, 'rebuildEvents 行应为 5 列（含地块编号）');
    assert.ok(Number.isInteger(row[4]) && row[4] >= 0 && row[4] < observed.rebuildSlots, '重建事件 lot 合法');
  }
  const summary = record.rebuildSummary;
  assert.ok(summary && typeof summary === 'object');
  assert.equal(summary.slots, observed.rebuildSlots, 'rebuildSummary.slots');
  assert.equal(summary.terraceSlots, observed.rebuildTerraceSlots, 'rebuildSummary.terraceSlots');
  assert.equal(summary.towerSlots, observed.rebuildTowerSlots, 'rebuildSummary.towerSlots');
  assert.equal(summary.rebuiltTotal, observed.rebuildSpawns.length, 'rebuildSummary.rebuiltTotal');
  assert.equal(summary.terraceRebuiltTotal, observed.rebuildEvents.filter((e) => e[2] === 2 && e[1] === 1).length);
  assert.equal(summary.towerRebuiltTotal, observed.rebuildEvents.filter((e) => e[2] === 2 && e[1] === 2).length);
  assert.equal(summary.eatenSources, observed.sourceEatenIds.size, 'rebuildSummary.eatenSources');
  // consumedTotal 计入原楼被吞及仍会开启下一轮冷却的重建体被吞；达到每址轮次上限的最后一次被吞不再计数，
  // 与 RebuildingSystem.stats 的既有口径一致（rebuildEvents 仍记录全部重建体被吞）。
  {
    const maxCycles = mpMaxRebuildCycles(record.seats.length);
    const cyclesByLot = new Map();
    let expectedConsumed = 0;
    for (const [tick, , action, , lot] of record.rebuildEvents) {
      void tick;
      if (action === 1) {
        expectedConsumed += 1;
      } else if (action === 2) {
        cyclesByLot.set(lot, (cyclesByLot.get(lot) ?? 0) + 1);
      } else if (action === 3) {
        if ((cyclesByLot.get(lot) ?? 0) < maxCycles) expectedConsumed += 1;
      }
    }
    assert.equal(summary.consumedTotal, expectedConsumed, 'consumedTotal 与重建轮次事件核对');
  }
  assert.equal(summary.activeRebuilt, observed.activeRebuildIds.size, 'activeRebuilt');
  assert.equal(summary.maxCyclesPerSlot, mpMaxRebuildCycles(record.seats.length), 'maxCyclesPerSlot');
  assert.equal(summary.maxActive, mpRebuildActiveCap(record.seats.length, summary.consumedTotal), 'maxActive');
  assert.equal(summary.maxPerCheck, mpRebuildMaxPerCheck(record.seats.length, summary.consumedTotal), 'maxPerCheck');
  assert.equal(summary.towerActiveCap, mpRebuildTowerActiveCap(summary.maxActive), 'towerActiveCap');
  if (expectedReason === 'finished') {
    assert.equal(observed.rebuildSpawns.length > 0, true, '必须实际发生重建');
    assert.ok(record.seats.some((s) => s.rebuiltEats > 0), '必须实际吞食重建体');
  }

  // eatPhases 汇总与最终分数/事件/小游戏分数流动一致。
  for (let i = 0; i < n; i++) {
    const rows = record.eatPhases.filter((r) => r[1] === i);
    const sum = (col) => rows.reduce((acc, r) => acc + r[col], 0);
    assert.equal(sum(2), eatStats[i].small, `seat ${i} 阶段 smallCount`);
    assert.equal(sum(3), eatStats[i].buildingOriginal, `seat ${i} 阶段原始 buildingCount`);
    assert.equal(sum(4), eatStats[i].towerOriginal, `seat ${i} 阶段原始 towerCount`);
    assert.equal(sum(5), eatStats[i].landmark, `seat ${i} 阶段 landmarkCount`);
    assert.equal(sum(6), eatStats[i].gold, `seat ${i} 阶段 goldCount`);
    assert.equal(sum(7), eatStats[i].rebuilt, `seat ${i} 阶段 rebuiltCount`);
    const points =
      sum(8) + sum(9) + sum(10) + sum(11) + sum(12) + sum(13) + sum(14) + sum(15) + sum(16);
    approxEqual(points, record.seats[i].score, `seat ${i} 阶段得分合计等于终局分数`);
    assert.equal(sum(14), record.seats[i].kills * OPPONENT_EAT_SCORE, `seat ${i} 阶段对手吞食得分`);
    const gameDelta = record.games.reduce((acc, row) => acc + row[2][i], 0);
    assert.equal(sum(15), gameDelta, `seat ${i} 阶段小游戏得分等于 games 变动合计`);
  }
}

function verifyGames(record, expectedRounds) {
  assert.equal(record.games.length, expectedRounds.length, 'games 次数不漏不重');
  for (let i = 0; i < expectedRounds.length; i++) {
    const row = record.games[i];
    const exp = expectedRounds[i];
    assert.equal(row[1], exp.gameId, `games[${i}] 玩法 ID`);
    assert.equal(row[0], exp.pauseTick, `games[${i}] 暂停触发 tick`);
    assert.deepEqual(row[2], exp.deltas, `games[${i}] 分数变动`);
    assert.equal(row[3], exp.cancelled ? 1 : 0, `games[${i}] cancelled 标记`);
    assert.equal(row[2].length, record.seats.length);
    assert.equal(row[2].reduce((a, b) => a + b, 0), 0, '小游戏分数变动零和');
  }
}

async function waitForNextRecord(dir, seen) {
  const files = await waitForFileCount(dir, seen.size + 1);
  const fresh = files.filter((f) => !seen.has(f));
  assert.equal(fresh.length, 1, `本次应恰好新增 1 个记录文件，实际新增 ${fresh.length}`);
  const loaded = await readRecordFile(fresh[0]);
  seen.add(fresh[0]);
  return loaded;
}

// ---------------------------------------------------------------------------
// HTTP / CLI
// ---------------------------------------------------------------------------

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'GET',
        agent: false,
        headers: { Connection: 'close' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.setTimeout(4000, () => req.destroy(new Error('http timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function verifyHttpDoesNotServeRecords(port, dir, loadedRecords, secrets) {
  const sample = loadedRecords[0];
  assert.ok(sample);
  const file = sample.file;
  const relFromRoot = path.relative(REPO_ROOT, file).split(path.sep).join('/');
  const relFromDir = path.relative(dir, file).split(path.sep).join('/');
  const attempts = [
    '/' + path.basename(file),
    '/' + relFromDir,
    '/' + relFromRoot,
    '/' + file.split(path.sep).map(encodeURIComponent).join('/'),
    '/records/' + path.basename(file),
    '/balance-records/' + path.basename(file),
    '/../' + relFromRoot,
    '/%2e%2e/' + encodeURIComponent(path.relative(process.cwd(), file)),
  ];
  for (const requestPath of attempts) {
    const res = await httpGet(port, requestPath);
    assert.notEqual(res.status, 200, `HTTP 不应可下载记录: ${requestPath}`);
    assert.notEqual(res.body.equals(await fsp.readFile(file)), true, 'HTTP 响应不得等于记录文件内容');
    const bodyText = res.body.toString('utf8');
    assert.equal(bodyText.includes('"rebuildSummary"'), false, 'HTTP 响应不得含记录 JSON 字段');
    for (const [secret, label] of secrets) {
      assert.equal(bodyText.includes(secret), false, `HTTP 响应不应暴露${label}`);
    }
  }
  const health = await httpGet(port, '/healthz');
  assert.equal(health.status, 200);
  const healthText = health.body.toString('utf8');
  const healthJson = JSON.parse(healthText);
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.port, undefined);
  for (const [secret, label] of secrets) {
    assert.equal(healthText.includes(secret), false, `/healthz 不应暴露${label}`);
  }
  return attempts.length;
}

function buildExpectedGroupSummary(groupRecords) {
  const finished = groupRecords.filter((r) => r.record.reason === 'finished');
  const seatHumans = groupRecords[0].record.seats.length;
  const aiCount = groupRecords[0].record.seats.filter((s) => !s.human).length;

  const humanCapSeats = [];
  const cappedValues = [];
  let gamesWithAnyCap = 0;
  let humanAiObserved = 0;
  let humanOfflineObserved = 0;
  let last30Samples = 0;
  let last30Zero = 0;
  let last30Games = 0;
  let towerHumanTotal = 0;
  let towerHumanAny = 0;
  let towerAiTotal = 0;
  let towerAiAny = 0;
  let minigameEvents = 0;
  let minigameGamesWithEvents = 0;
  let minigameAbsFlow = 0;
  let minigamePositiveFlow = 0;
  let minigameNetSum = 0;
  let minigameMaxSingle = 0;
  let minigameNonzero = 0;
  let finishedSeconds = 0;
  const byGame = new Map();

  for (const { record } of finished) {
    const hz = record.hz;
    const ticks = record.ticks;
    finishedSeconds += ticks / hz;
    let anyCap = false;
    record.seats.forEach((seat, seatIndex) => {
      if (!seat.human) return;
      humanCapSeats.push(seatIndex);
      if (seat.capTick !== null) {
        cappedValues.push(seat.capTick / hz);
        anyCap = true;
      }
      towerHumanTotal += seat.towerEats;
      if (seat.towerEats > 0) towerHumanAny += 1;
      const seatSamples = record.samples.filter((row) => row[1] === seatIndex);
      let aiObs = seat.aiControlled === true || (seat.takeoverTick !== null && seat.takeoverTick !== undefined);
      let offObs = seat.offline === true || (seat.disconnectTick !== null && seat.disconnectTick !== undefined);
      for (const row of seatSamples) {
        if ((row[6] & 2) !== 0) aiObs = true;
        if ((row[6] & 4) !== 0) offObs = true;
      }
      if (aiObs) humanAiObserved += 1;
      if (offObs) humanOfflineObserved += 1;
    });
    if (anyCap) gamesWithAnyCap += 1;
    record.seats.forEach((seat) => {
      if (seat.human) return;
      towerAiTotal += seat.towerEats;
      if (seat.towerEats > 0) towerAiAny += 1;
    });

    if (record.games.length > 0) minigameGamesWithEvents += 1;
    for (const row of record.games) {
      const id = row[1];
      const deltas = row[2];
      let absFlow = 0;
      let positive = 0;
      let net = 0;
      let maxSingle = 0;
      let nonzero = 0;
      for (const d of deltas) {
        const abs = Math.abs(d);
        absFlow += abs;
        if (d > 0) positive += d;
        if (d !== 0) nonzero += 1;
        if (abs > maxSingle) maxSingle = abs;
        net += d;
      }
      minigameEvents += 1;
      minigameAbsFlow += absFlow;
      minigamePositiveFlow += positive;
      minigameNetSum += net;
      if (maxSingle > minigameMaxSingle) minigameMaxSingle = maxSingle;
      minigameNonzero += nonzero;
      const entry = byGame.get(id) ?? { events: 0, totalAbsScoreFlow: 0 };
      entry.events += 1;
      entry.totalAbsScoreFlow += absFlow;
      byGame.set(id, entry);
    }

    const last30Start = Math.max(0, ticks - 30 * hz);
    let sawLast30 = false;
    for (const row of record.samples) {
      if (row[0] < last30Start || row[0] > ticks) continue;
      const seat = record.seats[row[1]];
      if (!seat?.human) continue;
      const flags = row[6];
      if ((flags & 1) === 0 || (flags & 2) !== 0 || (flags & 4) !== 0) continue;
      last30Samples += 1;
      sawLast30 = true;
      if (row[7] === 0) last30Zero += 1;
    }
    if (sawLast30) last30Games += 1;
  }

  const cappedSeconds = summarizeNumbers(cappedValues);
  const seats = humanCapSeats.length;
  const aiSeats = finished.length * aiCount;
  return {
    humans: seatHumans,
    ai: aiCount,
    games: {
      total: groupRecords.length,
      finished: finished.length,
      abandoned: groupRecords.filter((r) => r.record.reason === 'abandoned').length,
      shutdown: groupRecords.filter((r) => r.record.reason === 'shutdown').length,
      interrupted: groupRecords.filter((r) => r.record.reason !== 'finished').length,
    },
    compressedBytes: summarizeSizes(groupRecords.map((r) => r.compressedBytes)),
    finishedHumanCap: {
      seats,
      capped: cappedValues.length,
      uncapped: seats - cappedValues.length,
      capRate: seats > 0 ? cappedValues.length / seats : null,
      gamesWithAnyCap,
      cappedSeconds,
    },
    originalHumanTakeover: {
      scope: 'finished',
      originalHumanSeats: seats,
      aiControlledObserved: humanAiObserved,
      offlineObserved: humanOfflineObserved,
      noAiObserved: seats - humanAiObserved,
    },
    last30NoEdibleBuilding: {
      samples: last30Samples,
      zeroEdibleSamples: last30Zero,
      rate: last30Samples > 0 ? last30Zero / last30Samples : null,
      gamesWithSamples: last30Games,
    },
    towerEats: {
      human: {
        seats,
        total: towerHumanTotal,
        perSeatMean: seats > 0 ? towerHumanTotal / seats : null,
        seatsWithAny: towerHumanAny,
        anyRate: seats > 0 ? towerHumanAny / seats : null,
      },
      ai: {
        seats: aiSeats,
        total: towerAiTotal,
        perSeatMean: aiSeats > 0 ? towerAiTotal / aiSeats : null,
        seatsWithAny: towerAiAny,
        anyRate: aiSeats > 0 ? towerAiAny / aiSeats : null,
      },
    },
    minigames: {
      events: minigameEvents,
      gamesWithEvents: minigameGamesWithEvents,
      perFinishedGame: finished.length > 0 ? minigameEvents / finished.length : null,
      perFinishedMinute: finishedSeconds > 0 ? minigameEvents / (finishedSeconds / 60) : null,
      totalAbsScoreFlow: minigameAbsFlow,
      meanAbsScoreFlowPerEvent: minigameEvents > 0 ? minigameAbsFlow / minigameEvents : null,
      totalPositiveScoreFlow: minigamePositiveFlow,
      netDeltaSum: minigameNetSum,
      maxSingleDelta: minigameEvents > 0 ? minigameMaxSingle : null,
      nonzeroParticipantDeltas: minigameNonzero,
      byGame: [...byGame.entries()]
        .map(([id, e]) => ({
          id,
          events: e.events,
          totalAbsScoreFlow: e.totalAbsScoreFlow,
          meanAbsScoreFlowPerEvent: e.events > 0 ? e.totalAbsScoreFlow / e.events : null,
        }))
        .sort((a, b) => b.events - a.events || a.id.localeCompare(b.id)),
    },
  };
}

function verifyCliReport(report, loadedRecords, dir, secrets, cliJsonOutput, cliTextOutput) {
  assert.equal(report.dir, path.resolve(dir));
  assert.equal(report.files.scanned, loadedRecords.length);
  assert.equal(report.files.valid, loadedRecords.length);
  assert.equal(report.files.invalid, 0);
  assert.equal(report.files.unsupportedVersion, 0);
  assert.deepEqual(
    report.files.compressedBytes,
    summarizeSizes(loadedRecords.map((r) => r.compressedBytes)),
    'CLI 文件压缩体积摘要',
  );

  const expectedTotals = {
    games: loadedRecords.length,
    finished: loadedRecords.filter((r) => r.record.reason === 'finished').length,
    abandoned: loadedRecords.filter((r) => r.record.reason === 'abandoned').length,
    shutdown: loadedRecords.filter((r) => r.record.reason === 'shutdown').length,
    interrupted: loadedRecords.filter((r) => r.record.reason !== 'finished').length,
  };
  assert.deepEqual(report.totals, expectedTotals, 'CLI 正常/中断局总数');
  assert.equal(report.totals.interrupted, report.totals.abandoned + report.totals.shutdown);

  const grouped = new Map();
  for (const item of loadedRecords) {
    const record = item.record;
    const humans = record.seats.filter((s) => s.human).length;
    const ai = record.seats.length - humans;
    const key = `${humans}/${ai}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  assert.equal(report.groups.length, grouped.size, 'CLI 分组数');
  for (const group of report.groups) {
    const key = `${group.humans}/${group.ai}`;
    const groupRecords = grouped.get(key);
    assert.ok(groupRecords, `CLI 分组 ${key} 应存在`);
    const expected = buildExpectedGroupSummary(groupRecords);
    assert.equal(group.games.total, expected.games.total, `${key} 总对局`);
    assert.equal(group.games.finished, expected.games.finished, `${key} 完赛`);
    assert.equal(group.games.abandoned, expected.games.abandoned, `${key} abandoned`);
    assert.equal(group.games.shutdown, expected.games.shutdown, `${key} shutdown`);
    assert.equal(group.games.interrupted, expected.games.interrupted, `${key} 中断`);
    assert.deepEqual(group.compressedBytes, expected.compressedBytes, `${key} 分组压缩体积`);
    assert.equal(group.finishedHumanCap.seats, expected.finishedHumanCap.seats, `${key} 封顶分母`);
    assert.equal(group.finishedHumanCap.capped, expected.finishedHumanCap.capped, `${key} 封顶数`);
    assert.equal(group.finishedHumanCap.uncapped, expected.finishedHumanCap.uncapped, `${key} 未封顶数`);
    approxEqual(group.finishedHumanCap.capRate, expected.finishedHumanCap.capRate, `${key} 封顶率`);
    assert.equal(group.finishedHumanCap.gamesWithAnyCap, expected.finishedHumanCap.gamesWithAnyCap);
    assert.deepEqual(group.finishedHumanCap.cappedSeconds, expected.finishedHumanCap.cappedSeconds, `${key} 封顶时间`);
    assert.deepEqual(group.originalHumanTakeover, expected.originalHumanTakeover, `${key} 原真人接管口径`);
    assert.deepEqual(group.last30NoEdibleBuilding, expected.last30NoEdibleBuilding, `${key} 最后30秒`);
    assert.deepEqual(group.towerEats, expected.towerEats, `${key} 高塔吞食`);
    assert.deepEqual(group.minigames, expected.minigames, `${key} 小游戏统计`);
  }
  assert.equal(cliJsonOutput, `${JSON.stringify(report, null, 2)}\n`, 'CLI JSON 输出应与报告对象一致');
  assert.ok(cliTextOutput.includes('平衡分析（只读）'), 'CLI 文本报告应有固定标题');
  for (const [outputName, output] of [
    ['JSON 聚合输出', cliJsonOutput],
    ['文本报告', cliTextOutput],
  ]) {
    for (const [secret, label] of secrets) {
      assert.equal(output.includes(secret), false, `CLI ${outputName}不应出现${label}`);
    }
  }
}

async function runCliAnalysis(dir, json) {
  const args = ['--import', 'tsx', 'src/analyzeBalance.ts', '--dir', dir];
  if (json) args.push('--json');
  const res = spawnSync(process.execPath, args, {
    cwd: SERVER_DIR,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(res.status, 0, `analyzeBalance CLI 失败（status=${res.status}）: ${res.stderr}`);
  assert.ok(res.stdout && res.stdout.trim().length > 0, json ? 'CLI 应输出 JSON' : 'CLI 应输出文本报告');
  return res.stdout;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bh-balance-live-'));
  const dir = path.join(root, 'records');
  const secrets = new Map();
  const addedFiles = [];
  const seenFiles = new Set();
  let serverClosed = false;
  let h = null;

  try {
    h = await createHarness({
      config: { balanceRecordDir: dir, distDir: DIST_DIR },
      layoutFactory: (seed) => buildRoundLayout(seed),
    });
    assert.equal(h.server.getRoom ? true : false, true);
    addSecret(secrets, '127.0.0.1', 'IP');
    addSecret(secrets, '::1', 'IP');
    addSecret(secrets, 'localhost', 'IP');
    addSecret(secrets, h.url, '服务地址');

    // 等待临时目录/存储就绪不必要；记录目录按需在首局结束时创建。
    assert.ok(dir.startsWith(os.tmpdir()), '记录目录必须位于系统临时目录');

    const capture = async (label, meta) => {
      const loaded = await waitForNextRecord(dir, seenFiles);
      addedFiles.push({ ...loaded, label, meta });
      return loaded;
    };

    // ---------------------------------------------------------------------
    // 1) 2 人局（完赛 + 中途断线重连）
    // ---------------------------------------------------------------------
    {
      const names = uniqueNames(2);
      const { code, host, clients } = await openRoom(h, names, secrets);
      const { room, match, seatNames } = await startMatch(h, code, clients, secrets);
      const played = await playFullMatch(h, room, match, clients, secrets, {
        reconnectClientIndex: 1,
        reconnectAtTick: 900,
      });
      const loaded = await capture('2人-完赛#1(含重连)', {
        players: 2,
        reason: 'finished',
        seed: match.seed,
        ticks: match.tick + 1,
        seatCount: match.seats.length,
      });
      const record = loaded.record;
      verifyRecordBasics(record, loaded, {
        reason: 'finished',
        ticks: FRAME_COUNT,
        seed: match.seed,
        seatCount: 2,
        seatNames,
      });
      const sampleTicks = verifySampleRows(record, true);
      verifyRecordVsObserved(record, played.observed, played.result, 'finished');
      verifyGames(record, played.rounds);
      assert.ok(played.observed.kills.length >= 1);
      assert.ok(played.observed.respawns.length >= 1, '互吞后应有真实复活');
      assert.ok(played.observed.eats.length > 0);
      assert.ok(played.observed.eats.some((e) => e.entityId.startsWith('rebuild_')));

      // 重连：原席位事件 disconnect -> reconnect；离线采样 bit2；恢复后同一席位/玩家继续完赛。
      const rc = played.reconnectInfo;
      const disconnectEvents = record.seatEvents.filter((e) => e[1] === rc.seatIndex && e[2] === 1);
      const reconnectEvents = record.seatEvents.filter((e) => e[1] === rc.seatIndex && e[2] === 2);
      const takeoverEvents = record.seatEvents.filter((e) => e[2] === 3 || e[2] === 4);
      assert.equal(disconnectEvents.length, 1, '重连局应恰好记录一次掉线');
      assert.equal(reconnectEvents.length, 1, '重连局应恰好记录一次重连');
      assert.equal(takeoverEvents.length, 0, '窗口内重连不应 AI 接管');
      const offlineSamples = record.samples.filter((row) => row[1] === rc.seatIndex && (row[6] & 4) !== 0);
      assert.ok(offlineSamples.length >= 1, '离线窗口内应有 offline 采样');
      assert.equal(record.seats[rc.seatIndex].aiControlled, false);
      assert.equal(record.seats[rc.seatIndex].offline, false);
      assert.ok(record.seats[rc.seatIndex].disconnectTick !== null, '席位扩展字段保留掉线 tick');
      assert.equal(sampleTicks.size, 60 * 2);

      // 原房 rematch 再来一局：同房间新 matchId/seed/记录，不覆盖上一局。
      const match1Id = match.matchId;
      const match1Seed = match.seed;
      await rematchToLobby(h, code, host, clients, match1Id);
      const second = await startMatch(h, code, clients, secrets);
      assert.notEqual(second.match.matchId, match1Id, '再来一局应是新 matchId');
      assert.notEqual(second.match.seed, match1Seed, '再来一局应换 seed');
      const names2 = [];
      const played2 = await playFullMatch(h, second.room, second.match, clients, secrets, {});
      const loaded2 = await capture('2人-完赛#2(原房再来一局)', {
        players: 2,
        reason: 'finished',
        seed: second.match.seed,
        ticks: second.match.tick + 1,
        seatCount: second.match.seats.length,
      });
      verifyRecordBasics(loaded2.record, loaded2, {
        reason: 'finished',
        ticks: FRAME_COUNT,
        seed: second.match.seed,
        seatCount: 2,
        seatNames: second.seatNames,
      });
      verifySampleRows(loaded2.record, true);
      verifyRecordVsObserved(loaded2.record, played2.observed, played2.result, 'finished');
      verifyGames(loaded2.record, played2.rounds);
      assert.ok(played2.observed.kills.length >= 1);
      assert.equal(loaded2.record.seed === loaded.record.seed, false, '两局记录 seed 独立');
      assert.equal(addedFiles.length, 2, '原房两局应恰好两份记录');
      assert.equal(new Set(addedFiles.map((a) => a.file)).size, 2);
      void names2;
    }

    // ---------------------------------------------------------------------
    // 2) 4 人局完整 2400 帧
    // ---------------------------------------------------------------------
    {
      const names = uniqueNames(4);
      const { code, clients } = await openRoom(h, names, secrets);
      const { room, match, seatNames } = await startMatch(h, code, clients, secrets);
      const played = await playFullMatch(h, room, match, clients, secrets, {});
      const loaded = await capture('4人-完赛', {
        players: 4,
        reason: 'finished',
        seed: match.seed,
        ticks: match.tick + 1,
        seatCount: match.seats.length,
      });
      verifyRecordBasics(loaded.record, loaded, {
        reason: 'finished',
        ticks: FRAME_COUNT,
        seed: match.seed,
        seatCount: 4,
        seatNames,
      });
      verifySampleRows(loaded.record, true);
      verifyRecordVsObserved(loaded.record, played.observed, played.result, 'finished');
      verifyGames(loaded.record, played.rounds);
      assert.ok(played.observed.kills.length >= 1);
      assert.ok(loaded.record.seats.some((s) => s.rebuiltEats > 0));
      assert.equal(loaded.record.seatEvents.length, 0, '无掉线局不应有席位事件');
    }

    // ---------------------------------------------------------------------
    // 3) 8 人局完整 2400 帧
    // ---------------------------------------------------------------------
    {
      const names = uniqueNames(8);
      const { code, clients } = await openRoom(h, names, secrets);
      const { room, match, seatNames } = await startMatch(h, code, clients, secrets);
      const played = await playFullMatch(h, room, match, clients, secrets, {});
      const loaded = await capture('8人-完赛', {
        players: 8,
        reason: 'finished',
        seed: match.seed,
        ticks: match.tick + 1,
        seatCount: match.seats.length,
      });
      verifyRecordBasics(loaded.record, loaded, {
        reason: 'finished',
        ticks: FRAME_COUNT,
        seed: match.seed,
        seatCount: 8,
        seatNames,
      });
      verifySampleRows(loaded.record, true);
      verifyRecordVsObserved(loaded.record, played.observed, played.result, 'finished');
      verifyGames(loaded.record, played.rounds);
      assert.ok(played.observed.kills.length >= 1);
      assert.ok(loaded.record.seats.some((s) => s.rebuiltEats > 0));
      assert.equal(loaded.record.seatEvents.length, 0, '无掉线局不应有席位事件');
    }

    // ---------------------------------------------------------------------
    // 4) 全员主动退出（2 人局中途全部 leave -> abandoned）
    // ---------------------------------------------------------------------
    {
      const names = uniqueNames(2);
      const { code, clients } = await openRoom(h, names, secrets);
      const { room, match, seatNames } = await startMatch(h, code, clients, secrets);
      const partial = await drivePartialFrames(h, room, match, clients, 120);
      const completedBeforeLeave = match.tick + 1;
      assert.equal(room.phase, 'playing');
      for (const c of clients) {
        c.send({ type: 'leave', roomId: code, matchId: match.matchId });
      }
      await flush(4);
      h.clock.advance(50);
      await flush(4);
      await waitUntil(() => h.server.getRoom(code) === undefined, 4000);
      const loaded = await capture('2人-全员退出', {
        players: 2,
        reason: 'abandoned',
        seed: match.seed,
        ticks: completedBeforeLeave,
        seatCount: match.seats.length,
      });
      verifyRecordBasics(loaded.record, loaded, {
        reason: 'abandoned',
        ticks: completedBeforeLeave,
        seed: match.seed,
        seatCount: 2,
        seatNames,
      });
      verifySampleRows(loaded.record, false);
      verifyRecordVsObserved(loaded.record, partial.observed, null, 'abandoned');
      assert.ok(completedBeforeLeave > 0 && completedBeforeLeave < FRAME_COUNT);
      assert.ok(loaded.record.seats.every((s) => s.rank === null));
      assert.ok(loaded.record.seats.every((s) => s.aiControlled === true), '全员退出后席位转 AI');
      for (let i = 0; i < 2; i++) {
        assert.equal(loaded.record.seatEvents.filter((e) => e[1] === i && e[2] === 4).length, 1, '主动离房事件');
      }
    }

    // ---------------------------------------------------------------------
    // HTTP：确认对局记录不可通过 HTTP 下载（在停服前、已有真实文件时检查）
    // ---------------------------------------------------------------------
    const httpAttempts = await verifyHttpDoesNotServeRecords(h.port, dir, addedFiles, secrets);

    // ---------------------------------------------------------------------
    // 5) 停服（4 人局进行中 server.close -> shutdown）
    // ---------------------------------------------------------------------
    {
      const names = uniqueNames(4);
      const { code, clients } = await openRoom(h, names, secrets);
      const { room, match, seatNames } = await startMatch(h, code, clients, secrets);
      const partial = await drivePartialFrames(h, room, match, clients, 100);
      const completedBeforeClose = match.tick + 1;
      assert.equal(room.phase, 'playing');
      await h.server.close();
      serverClosed = true;
      const loaded = await capture('4人-停服', {
        players: 4,
        reason: 'shutdown',
        seed: match.seed,
        ticks: completedBeforeClose,
        seatCount: match.seats.length,
      });
      verifyRecordBasics(loaded.record, loaded, {
        reason: 'shutdown',
        ticks: completedBeforeClose,
        seed: match.seed,
        seatCount: 4,
        seatNames,
      });
      verifySampleRows(loaded.record, false);
      verifyRecordVsObserved(loaded.record, partial.observed, null, 'shutdown');
      assert.ok(completedBeforeClose > 0 && completedBeforeClose < FRAME_COUNT);
      assert.ok(loaded.record.seats.every((s) => s.rank === null));
      assert.equal(loaded.record.seatEvents.length, 0);
    }

    // 文件总数/无残留临时文件检查。
    const finalFiles = listGzFiles(dir);
    assert.equal(finalFiles.length, addedFiles.length, '记录文件总数应等于游戏局数且无多写');
    assert.equal(new Set(finalFiles).size, finalFiles.length, '记录文件名不重复');
    assert.deepEqual(finalFiles, [...seenFiles].sort(), '逐次捕获的文件恰为目录内全部记录');
    const allFiles = listFilesRecursive(dir);
    assert.equal(allFiles.some((f) => !f.endsWith('.json.gz') && !f.endsWith('.json')), false);
    assert.equal(allFiles.some((f) => path.basename(f).includes('.tmp')), false, '不得残留临时文件');
    for (const item of addedFiles) assert.equal(finalFiles.includes(item.file), true);

    // 隐私检查：所有真实昵称/token/roomId/matchId/playerId/IP 均不得出现在逐文件解压正文或文件名。
    for (const item of addedFiles) assertRecordPrivacy(item, secrets, dir);
    await assertRecordFileModes(addedFiles, dir);

    // CLI --dir <临时目录> --json/文本 只读核对摘要，且输出不泄露昵称等敏感信息。
    const beforeCliFiles = listFilesRecursive(dir).map((f) => [f, fs.statSync(f).size]);
    const cliJsonOutput = await runCliAnalysis(dir, true);
    const cliTextOutput = await runCliAnalysis(dir, false);
    const afterCliFiles = listFilesRecursive(dir).map((f) => [f, fs.statSync(f).size]);
    assert.deepEqual(afterCliFiles, beforeCliFiles, 'CLI 运行不应修改/新增记录文件');
    const report = JSON.parse(cliJsonOutput);
    verifyCliReport(report, addedFiles, dir, secrets, cliJsonOutput, cliTextOutput);

    // ---------------------------------------------------------------------
    // 输出报告：逐局字节数、三种人数完赛样本体积及千局估算、正常/中断统计
    // ---------------------------------------------------------------------
    const lines = [];
    lines.push('[balance-live] 全部验收通过');
    lines.push(`服务: 随机本地端口 ${h.port}（仅 127.0.0.1），临时目录: ${root}`);
    lines.push(`对局记录（逐文件解压核对，共 ${addedFiles.length} 局）:`);
    for (const item of addedFiles) {
      const rec = item.record;
      lines.push(
        `  - ${item.label}: ${REASON_TEXT[rec.reason]} ticks=${rec.ticks} 席位=${rec.seats.length} ` +
          `未压缩=${item.uncompressedBytes} B 压缩=${item.compressedBytes} B ` +
          `互吞=${rec.kills.length} 重建吞食=${rec.seats.reduce((a, s) => a + s.rebuiltEats, 0)} ` +
          `小游戏=${rec.games.length} 文件=${path.relative(dir, item.file)}`,
      );
    }
    const finishedCount = addedFiles.filter((i) => i.record.reason === 'finished').length;
    const abandonedCount = addedFiles.filter((i) => i.record.reason === 'abandoned').length;
    const shutdownCount = addedFiles.filter((i) => i.record.reason === 'shutdown').length;
    lines.push(
      `正常与中断局统计: 总计 ${addedFiles.length} 局，正常完赛 ${finishedCount} 局，中断 ${abandonedCount + shutdownCount} 局` +
        `（全员退出 abandoned ${abandonedCount}，停服 shutdown ${shutdownCount}）`,
    );
    lines.push('按真人席位的正常完赛样本体积与千局占用估计（脚本样本，非全量生产统计）:');
    for (const players of [2, 4, 8]) {
      const recs = addedFiles.filter((i) => i.record.reason === 'finished' && i.meta.players === players);
      assert.ok(recs.length >= 1, `${players} 人至少一场完整 2400 帧完赛`);
      const u = summarizeSizes(recs.map((r) => r.uncompressedBytes));
      const c = summarizeSizes(recs.map((r) => r.compressedBytes));
      const estimate = (mean) => `${((mean * 1000) / (1024 * 1024)).toFixed(3)} MiB (${Math.round(mean * 1000)} B)`;
      lines.push(
        `  - ${players} 人（样本 ${recs.length} 局）: 每局未压缩 平均 ${Math.round(u.mean)} B（${u.min}~${u.max}），` +
          `压缩 平均 ${Math.round(c.mean)} B（${c.min}~${c.max}）；` +
          `1000 局估算 未压缩 ${estimate(u.mean)}，压缩 ${estimate(c.mean)}`,
      );
    }
    lines.push('seatNames 每局增量（同一份修后真实完赛记录对象含/去 seatNames，相同 JSON.stringify + gzip 默认设置）:');
    for (const players of [2, 4, 8]) {
      const recs = addedFiles.filter((i) => i.record.reason === 'finished' && i.meta.players === players);
      for (const item of recs) {
        const d = measureSeatNamesOverhead(item.record);
        assert.ok(d.addedUncompressed > 0, 'seatNames 应带来正的未压缩增量');
        assert.ok(d.addedCompressed > 0, 'seatNames 应带来正的压缩增量');
        const extra = (bytes) => `${((bytes * 1000) / (1024 * 1024)).toFixed(3)} MiB (${Math.round(bytes * 1000)} B)`;
        lines.push(
          `  - ${players} 人 ${item.label}: 每局新增 未压缩 +${d.addedUncompressed} B` +
            `（含 seatNames ${d.uncompressedWith} B / 去 seatNames ${d.uncompressedWithout} B），` +
            `压缩 +${d.addedCompressed} B（含 ${d.compressedWith} B / 去 ${d.compressedWithout} B）；` +
            `1000 局额外空间 未压缩 ${extra(d.addedUncompressed)}，压缩 ${extra(d.addedCompressed)}`,
        );
      }
    }
    lines.push(
      `隐私检查: 逐文件解压核对 ${addedFiles.length} 个文件，正文昵称仅存在于顶层 seatNames（每席 1:1）；` +
        `seatNames 之外昵称/token/roomId/matchId/playerId/IP 命中 0 次，文件名/路径及 HTTP/healthz/CLI 文本与 JSON 均未暴露昵称等敏感信息；文件权限 600、目录 700`,
    );
    lines.push(
      `HTTP 不可下载记录: 对真实记录路径及常见路径 ${httpAttempts} 次请求均非 200 且响应不含记录；/healthz 200 无敏感信息`,
    );
    lines.push(
      `CLI --dir --json: 文件 ${report.files.scanned}/有效 ${report.files.valid}（invalid=${report.files.invalid}, unsupported=${report.files.unsupportedVersion}），` +
        `总计 ${report.totals.games}（完赛 ${report.totals.finished}，中断 ${report.totals.interrupted}；abandoned ${report.totals.abandoned}，shutdown ${report.totals.shutdown}），` +
        `分组 ${report.groups.map((g) => `${g.humans}人:${g.games.total}局`).join(' / ')}，摘要核对一致`,
    );
    lines.push('以上均为本临时目录内可重复验收脚本产生的样本，不代表线上长期平均值。');
    for (const line of lines) {
      for (const [secret, label] of secrets) {
        if (label === 'IP' || label === '服务地址') continue;
        assert.equal(line.includes(secret), false, `验收输出日志不应暴露${label}`);
      }
    }
    console.log(lines.join('\n'));
  } finally {
    if (h) {
      try {
        if (!serverClosed) await h.server.close();
      } catch {
        /* ignore */
      }
      try {
        await h.close();
      } catch {
        /* ignore */
      }
    }
    await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[balance-live] 验收失败:', err?.stack ?? err);
  process.exitCode = 1;
});
