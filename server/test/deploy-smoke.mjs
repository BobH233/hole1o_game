#!/usr/bin/env node
// 部署验收冒烟脚本（Node 22 + 已有 ws 依赖；仅使用公开 HTTP/WS 接口）。
//
// 目标严格限制为环境变量传入的 127.0.0.1 回环 HTTP 端口（DEPLOY_SMOKE_PORT）；
// 不读取/不打印任何凭据（reconnectToken 永不输出），不修改容器或服务端文件。
//
// 短测（默认，约 5 秒）：
//   /healthz、同源首页与其打包 JS/CSS 加载；两个真实 WS 客户端用中文昵称建房/加入/准备/倒计时开局；
//   双端收到同一张新地图 full 与初始 delta（tick=0, baseTick=-1）；真实移动输入使双方移动；
//   A 收集最近静态食物，验证吞食事件归属 A 且双端事件流一致；最后关闭自己的连接。
//
// 长测（--long 或 DEPLOY_SMOKE_LONG=1，真实约 120 秒）：
//   默认 2 个真实 WS 客户端；可选 DEPLOY_SMOKE_CLIENTS=8 进行满 8 真人房长测。
//   整局按约 20Hz 持续发送正常移动意图（中途整段松手发零向量、周期性换向），
//   记录每端接收的应用层字节、差量条数、输入确认(acks)、起止时间与终局；
//   核对每端 2400 条连续差量（tick 0..2399、baseTick 连续）、双端/八端终局结算一致、
//   getResult 幂等、原房再来一局（新局号/新地图）以及第二局所有客户端可操作，最后关闭连接。
//
// 用法（在仓库根目录或任意目录）：
//   DEPLOY_SMOKE_PORT=18080 node server/test/deploy-smoke.mjs
//   DEPLOY_SMOKE_PORT=18080 node server/test/deploy-smoke.mjs --long
//   DEPLOY_SMOKE_PORT=18080 DEPLOY_SMOKE_CLIENTS=8 node server/test/deploy-smoke.mjs --long
// 可选环境变量：
//   DEPLOY_SMOKE_PORT        必填，127.0.0.1 回环 HTTP 端口（1..65535）
//   DEPLOY_SMOKE_CLIENTS     2..8，默认 2；非 2 仅支持长测（--long）
//   DEPLOY_SMOKE_LONG        设为 1 等价于 --long
//   DEPLOY_SMOKE_TIMEOUT_MS  整体看门狗超时（毫秒）；默认短测 75000、长测 240000（8 客户端与网络较慢时可调大）
// 退出码：0 成功；1 断言/网络/超时失败；2 参数错误。

import process from 'node:process';
import WebSocket from 'ws';

const HOST = '127.0.0.1';
const rawPort = (process.env.DEPLOY_SMOKE_PORT ?? '').trim();
if (!/^[0-9]+$/.test(rawPort)) {
  console.error('[deploy-smoke] 需要环境变量 DEPLOY_SMOKE_PORT=<1..65535>（目标固定为 127.0.0.1 回环端口）');
  process.exit(2);
}
const PORT = Number(rawPort);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535 || rawPort.startsWith('0')) {
  console.error('[deploy-smoke] DEPLOY_SMOKE_PORT 必须是 1..65535 的整数端口');
  process.exit(2);
}
const LONG = process.argv.includes('--long') || process.env.DEPLOY_SMOKE_LONG === '1';
const rawClients = (process.env.DEPLOY_SMOKE_CLIENTS ?? '2').trim();
if (!/^[0-9]+$/.test(rawClients)) {
  console.error('[deploy-smoke] DEPLOY_SMOKE_CLIENTS 必须是 2..8 的整数');
  process.exit(2);
}
const CLIENT_COUNT = Number(rawClients);
if (!Number.isInteger(CLIENT_COUNT) || CLIENT_COUNT < 2 || CLIENT_COUNT > 8) {
  console.error('[deploy-smoke] DEPLOY_SMOKE_CLIENTS 必须是 2..8 的整数');
  process.exit(2);
}
if (!LONG && CLIENT_COUNT !== 2) {
  console.error('[deploy-smoke] 满房（>2 客户端）验证仅支持长测：请追加 --long 或设置 DEPLOY_SMOKE_LONG=1');
  process.exit(2);
}
const DEFAULT_TIMEOUT = LONG ? 240_000 : 75_000;
// 开局等待上限：3 秒倒计时 + 地图工作线程 15 秒超时 + 余量；慢机上留够预算。
const ROUND_START_TIMEOUT_MS = 30_000;
const parsedTimeout = Number(process.env.DEPLOY_SMOKE_TIMEOUT_MS ?? '');
const GLOBAL_TIMEOUT_MS = Number.isFinite(parsedTimeout) && parsedTimeout >= 5_000 ? Math.floor(parsedTimeout) : DEFAULT_TIMEOUT;

const BASE = `http://${HOST}:${PORT}`;
const WS_URL = `ws://${HOST}:${PORT}/ws`;
const NAMES = ['容器验收甲', '容器验收乙', '容器验收丙', '容器验收丁', '容器验收戊', '容器验收己', '容器验收庚', '容器验收辛'];
const LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

const clients = new Set();
let watchdog = null;
let finished = false;
let activeDriver = null;
let activeRoomCode = '';

function safeText(value) {
  let text = String(value)
    .replace(/[0-9a-f]{32,}/gi, '[redacted]')
    .replace(/(reconnectToken|token)(["'\s:=]+)[^"',\s}]+/gi, '$1$2[redacted]');
  if (activeRoomCode) {
    const masked = `${activeRoomCode.slice(0, 2)}**${activeRoomCode.slice(-1)}`;
    text = text.split(activeRoomCode).join(masked);
  }
  return text;
}

function logLine(message) {
  console.log(safeText(message));
}

function describeServerError(msg) {
  const code = String(msg?.code ?? 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || 'UNKNOWN';
  return `服务端错误码 ${code}`;
}

function fail(message) {
  throw new Error(safeText(message));
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) fail(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

function assertJsonEqual(a, b, message) {
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  if (ja !== jb) fail(`${message} (JSON 不一致，长度 ${ja?.length ?? 0} vs ${jb?.length ?? 0})`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalize2(x, z) {
  const len = Math.hypot(x, z);
  return len > 1e-6 ? { x: x / len, z: z / len } : { x: 0, z: 0 };
}

function rawByteLength(data) {
  if (Buffer.isBuffer(data)) return data.length;
  if (Array.isArray(data)) return Buffer.concat(data).length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  return Buffer.byteLength(String(data));
}

function stopClientSockets() {
  for (const c of clients) {
    try {
      if (c.ws && c.ws.readyState !== WebSocket.CLOSED) c.ws.terminate();
    } catch {
      /* ignore */
    }
  }
}

function armWatchdog() {
  watchdog = setTimeout(() => {
    console.error(`[deploy-smoke] FAIL: 总超时 ${GLOBAL_TIMEOUT_MS}ms（${LONG ? `长测 ${CLIENT_COUNT} 客户端` : '短测'}）`);
    activeDriver?.stop();
    stopClientSockets();
    process.exit(1);
  }, GLOBAL_TIMEOUT_MS);
}

async function httpGet(path) {
  assert(path.startsWith('/') && !path.startsWith('//'), '仅允许同源回环相对路径');
  try {
    return await fetch(BASE + path, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: { Connection: 'close' },
    });
  } catch (err) {
    fail(`HTTP GET ${path} 失败：${err?.message ?? err}`);
  }
}

async function checkHttpAndAssets() {
  const healthRes = await httpGet('/healthz');
  assertEqual(healthRes.status, 200, 'GET /healthz 状态');
  assert((healthRes.headers.get('content-type') ?? '').includes('application/json'), '/healthz 应返回 JSON');
  const healthText = await healthRes.text();
  assert(!/reconnectToken|token/i.test(healthText), '/healthz 不应含凭据字段');
  let health;
  try {
    health = JSON.parse(healthText);
  } catch {
    fail('/healthz 不是合法 JSON');
  }
  assert(health && health.ok === true, '/healthz ok 应为 true');
  assert(Number.isFinite(health.protocolVersion), '/healthz 缺少 protocolVersion');
  assert(Number.isFinite(health.rooms) && Number.isFinite(health.connections), '/healthz 缺少 rooms/connections');
  logLine(`[deploy-smoke] healthz ok protocolVersion=${health.protocolVersion} rooms=${health.rooms} connections=${health.connections}`);

  const indexRes = await httpGet('/');
  assertEqual(indexRes.status, 200, 'GET / 状态');
  assert((indexRes.headers.get('content-type') ?? '').toLowerCase().includes('text/html'), '首页 Content-Type 应为 text/html');
  const html = await indexRes.text();
  assert(html.length > 200 && /<html[\s>]/i.test(html), '首页 HTML 为空或异常');

  const origin = new URL(BASE + '/').origin;
  const scriptRefs = [];
  const cssRefs = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    if (!m[1].startsWith('data:')) scriptRefs.push(m[1]);
  }
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = (/\brel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? '').toLowerCase();
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (href && rel.split(/\s+/).includes('stylesheet') && !href.startsWith('data:')) cssRefs.push(href);
  }
  assert(scriptRefs.length >= 1, '首页未找到打包后的 JS <script src>');
  assert(cssRefs.length >= 1, '首页未找到 CSS <link rel="stylesheet">');
  let jsOk = 0;
  let cssOk = 0;
  for (const ref of scriptRefs) {
    const u = new URL(ref, BASE + '/');
    assertEqual(u.origin, origin, '首页 JS 必须同源');
    const res = await httpGet(u.pathname + u.search);
    assertEqual(res.status, 200, `JS 资源 ${u.pathname} 状态`);
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    assert(type.includes('javascript') || type.includes('ecmascript'), `JS 资源 Content-Type 异常: ${type}`);
    assert((await res.text()).length > 100, `JS 资源响应过小: ${u.pathname}`);
    jsOk += 1;
  }
  for (const ref of cssRefs) {
    const u = new URL(ref, BASE + '/');
    assertEqual(u.origin, origin, '首页 CSS 必须同源');
    const res = await httpGet(u.pathname + u.search);
    assertEqual(res.status, 200, `CSS 资源 ${u.pathname} 状态`);
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    assert(type.includes('text/css'), `CSS 资源 Content-Type 异常: ${type}`);
    assert((await res.text()).length > 50, `CSS 资源响应过小: ${u.pathname}`);
    cssOk += 1;
  }
  logLine(`[deploy-smoke] 同源首页与静态资源 ok: html=${html.length}B js=${jsOk} css=${cssOk}`);
}

class SmokeClient {
  constructor(label) {
    this.label = label;
    this.ws = null;
    this.messages = []; // 仅保存非 delta 消息，避免 8 客户端长测内存膨胀；delta 状态由 log 维护
    this.waiters = [];
    this.closed = false;
    this.welcome = null;
    this.roomState = null;
    this.lastError = null;
    this.bytesTotal = 0;
    this.bytesByMatch = new Map();
    this.matchLogs = new Map();
  }

  async connect() {
    this.ws = new WebSocket(WS_URL, { handshakeTimeout: 5_000, perMessageDeflate: false });
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`${this.label} WS 连接超时`));
        }
      }, 6_000);
      this.ws.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      this.ws.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`${this.label} WS 连接失败: ${err?.message ?? err}`));
      });
    });
    this.ws.on('message', (data) => this.onMessage(data));
    this.ws.on('close', () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error(`${this.label} WS 已关闭（等待 ${w.label}）`));
      }
    });
    this.ws.on('error', () => {
      /* close 事件会处理；不输出底层错误详情 */
    });
    clients.add(this);
  }

  logFor(matchId) {
    let log = this.matchLogs.get(matchId);
    if (!log) {
      log = {
        matchId,
        full: null,
        lastTick: null,
        deltaCount: 0,
        errors: [],
        events: [],
        lastEventId: 0,
        latestHoles: new Map(),
        acks: {},
        recent: [],
        firstDelta: null,
        firstDeltaAt: null,
        lastDeltaAt: null,
        resultAt: null,
        resultMessage: null,
        resultFromDelta: null,
        bytesAtResult: 0,
      };
      this.matchLogs.set(matchId, log);
    }
    return log;
  }

  onMessage(data) {
    const rawLen = rawByteLength(data);
    this.bytesTotal += rawLen;
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.matchId === 'string') {
      this.bytesByMatch.set(msg.matchId, (this.bytesByMatch.get(msg.matchId) ?? 0) + rawLen);
    }
    this.track(msg);
    if (msg.type === 'delta') return; // 不保留历史 delta 对象；等待器只等待非 delta 控制/结果消息
    this.messages.push(msg);
    const idx = this.messages.length - 1;
    const remaining = [];
    for (const w of this.waiters) {
      if (w.errorPred && idx >= w.from && msg.type === 'error' && w.errorPred(msg)) {
        clearTimeout(w.timer);
        w.reject(new Error(`${this.label} 等待 ${w.label} 失败：${describeServerError(msg)}`));
      } else if (idx >= w.from && w.pred(msg)) {
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  track(msg) {
    if (msg.type === 'welcome') {
      this.welcome = msg;
      return;
    }
    if (msg.type === 'roomState') {
      this.roomState = msg;
      return;
    }
    if (msg.type === 'error') {
      this.lastError = { code: String(msg.code ?? 'UNKNOWN'), at: Date.now() };
      return;
    }
    if (msg.type === 'full') {
      const log = this.logFor(msg.matchId);
      log.full = msg;
      log.lastTick = msg.tick;
      log.lastEventId = msg.lastEventId ?? 0;
      log.latestHoles = new Map();
      for (const h of msg.holes) log.latestHoles.set(h.id, { ...h });
      log.acks = { ...(msg.acks ?? {}) };
      return;
    }
    if (msg.type === 'delta') {
      const log = this.logFor(msg.matchId);
      const now = Date.now();
      if (log.firstDeltaAt === null) log.firstDeltaAt = now;
      log.lastDeltaAt = now;
      if (log.firstDelta === null) log.firstDelta = msg;
      if (log.lastTick === null || log.lastTick === undefined) log.errors.push(`delta tick=${msg.tick} 之前没有 full/tick 基线`);
      const expectedBase = log.lastTick;
      if (msg.baseTick !== expectedBase) log.errors.push(`tick ${msg.tick} baseTick=${msg.baseTick} 期望 ${expectedBase}`);
      if (expectedBase !== null && expectedBase !== undefined && msg.tick !== expectedBase + 1) log.errors.push(`tick 不连续: ${expectedBase} -> ${msg.tick}`);
      if (msg.tick > 2399) log.errors.push(`出现越界 tick ${msg.tick}`);
      if (msg.tick === 2399 && msg.phase !== 'ended') log.errors.push('帧 2399 phase 应为 ended');
      if (msg.tick < 2399 && msg.phase !== 'playing') log.errors.push(`帧 ${msg.tick} phase 异常 ${msg.phase}`);
      let evOk = true;
      for (const ev of msg.events ?? []) {
        if (!(ev.id > log.lastEventId)) {
          log.errors.push(`事件编号未递增: id=${ev.id} prev=${log.lastEventId}`);
          evOk = false;
        }
        log.lastEventId = Math.max(log.lastEventId, ev.id);
        if (ev.tick !== msg.tick) log.errors.push(`事件 ${ev.id} tick=${ev.tick} 与差量 tick=${msg.tick} 不一致`);
        log.events.push(ev);
      }
      if (evOk && msg.lastEventId !== log.lastEventId) log.errors.push(`tick ${msg.tick} lastEventId=${msg.lastEventId} 与累计事件 ${log.lastEventId} 不一致`);
      for (const hd of msg.holes ?? []) {
        const prev = log.latestHoles.get(hd.id) ?? {};
        log.latestHoles.set(hd.id, { ...prev, ...hd });
      }
      log.acks = { ...(msg.acks ?? {}) };
      log.lastTick = msg.tick;
      log.deltaCount += 1;
      if (msg.result) log.resultFromDelta = msg.result;
      const snap = { tick: msg.tick, acks: { ...log.acks }, holes: {} };
      for (const [id, h] of log.latestHoles) snap.holes[id] = { ...h };
      log.recent.push(snap);
      if (log.recent.length > 12) log.recent.shift();
      return;
    }
    if (msg.type === 'result') {
      const log = this.logFor(msg.matchId);
      log.resultMessage = msg;
      log.resultAt = Date.now();
      log.bytesAtResult = this.bytesByMatch.get(msg.matchId) ?? 0;
    }
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) fail(`${this.label} 连接未打开，无法发送 ${obj?.type}`);
    this.ws.send(JSON.stringify(obj));
  }

  waitFor(pred, timeoutMs, label, from = 0, opts = {}) {
    for (let i = from; i < this.messages.length; i++) {
      if (pred(this.messages[i])) return Promise.resolve(this.messages[i]);
    }
    const errorPred = typeof opts.errorPred === 'function' ? opts.errorPred : null;
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        errorPred,
        from,
        label,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          const err = this.lastError;
          const errSuffix = err ? `（最近${describeServerError({ code: err.code })}）` : '';
          reject(new Error(`${this.label} 等待 ${label} 超时${errSuffix}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  waitForNew(pred, timeoutMs, label, opts = {}) {
    return this.waitFor(pred, timeoutMs, label, this.messages.length, opts);
  }

  async closeGracefully() {
    clients.delete(this);
    if (!this.ws || this.closed || this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          this.ws.terminate();
        } catch {
          /* ignore */
        }
        resolve();
      }, 1_500);
      this.ws.once('close', done);
      try {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000, 'smoke done');
        else this.ws.terminate();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

/** 判断从 from 到 to 的直线路径是否避开不可吞静物（仅用于自动驶向最近静态食物）。 */
function pathClear(layout, from, to, holeR) {
  const dist = Math.hypot(to.x - from.x, to.z - from.z);
  const steps = Math.max(2, Math.ceil(dist / 0.25));
  const pad = holeR * 0.38 + 0.3;
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const x = from.x + (to.x - from.x) * t;
    const z = from.z + (to.z - from.z) * t;
    for (const d of layout.entities) {
      if (d.kind === 'gold' || d.routeId) continue;
      if (d.size <= holeR) continue;
      if (d.kind === 'house' || d.kind === 'building' || d.kind === 'tall') {
        const ex = (d.w ?? 4) / 2 + pad;
        const ez = (d.d ?? 4) / 2 + pad;
        if (Math.abs(x - d.x) < ex && Math.abs(z - d.z) < ez) return false;
      } else if (d.kind === 'landmark') {
        const r = d.variant === 'landmark_ferris' ? 3.5 : d.variant === 'landmark_cupcake' ? 3.2 : 2.95;
        if (Math.hypot(x - d.x, z - d.z) < r + pad) return false;
      } else if (d.solidR > 0) {
        if (Math.hypot(x - d.x, z - d.z) < d.solidR + pad) return false;
      }
    }
  }
  return true;
}

function pickStaticFoodTarget(full, playerId) {
  const hole = full.holes.find((h) => h.id === playerId);
  assert(hole, 'full 中缺少本地玩家洞');
  const stateById = new Map(full.entities.map((e) => [e.id, e]));
  const candidates = [];
  for (const def of full.layout.entities) {
    if (['gold', 'cargo', 'drop', 'landmark'].includes(def.kind) || def.routeId) continue;
    if (!(def.size <= hole.r + 1e-9)) continue;
    const st = stateById.get(def.id);
    if (!st || !st.active) continue;
    const dist = Math.hypot(st.x - hole.x, st.z - hole.z);
    if (dist > 40) continue;
    candidates.push({ id: def.id, x: st.x, z: st.z, score: def.score ?? 0, dist });
  }
  candidates.sort((a, b) => a.dist - b.dist || a.id.localeCompare(b.id));
  assert(candidates.length > 0, '出生点附近没有可立即吞食的静态食物（布局不符合公平性要求）');
  return candidates.find((c) => pathClear(full.layout, hole, c, hole.r)) ?? candidates[0];
}

function eventSignature(ev) {
  return [ev.id, ev.tick, ev.type, ev.holeId ?? ev.eaterId ?? '', ev.victimId ?? '', ev.entityId ?? ''];
}

async function waitDeltaCount(client, matchId, count, timeoutMs, label) {
  const log = client.logFor(matchId);
  const deadline = Date.now() + timeoutMs;
  while (log.deltaCount < count) {
    if (Date.now() > deadline) {
      const suffix = client.lastError ? `（最近服务器错误码 ${client.lastError.code}）` : '';
      fail(`${client.label} 等待 ${label}（deltaCount>=${count}）超时，当前 ${log.deltaCount}${suffix}`);
    }
    await sleep(20);
  }
  return log;
}

async function waitCommonTick(infos, matchId, minTick, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const logs = infos.map((x) => x.client.logFor(matchId));
    if (logs.every((l) => typeof l.lastTick === 'number' && l.lastTick >= minTick)) {
      const sets = logs.map((l) => new Set(l.recent.map((s) => s.tick).filter((t) => t >= minTick)));
      const common = [...sets[0]].filter((t) => sets.every((s) => s.has(t))).sort((a, b) => b - a)[0];
      if (common !== undefined) {
        return { tick: common, snaps: logs.map((l) => l.recent.find((s) => s.tick === common)) };
      }
    }
    if (Date.now() > deadline) fail(`未在时限内找到 ${infos.length} 端共同 tick（>=${minTick}）`);
    await sleep(25);
  }
}

function baseDirectionFromHole(hole, index, count) {
  const inward = normalize2(-hole.x, -hole.z);
  if (Math.hypot(inward.x, inward.z) > 0.2) return inward;
  const ang = (index * 2 * Math.PI) / Math.max(1, count);
  return { x: Math.cos(ang), z: Math.sin(ang) };
}

async function leaveAndClose(infos, code, matchId) {
  try {
    for (const info of infos) {
      if (info.client.ws?.readyState === WebSocket.OPEN) info.client.send({ type: 'leave', roomId: code, matchId });
    }
    await sleep(150);
  } catch {
    /* ignore */
  }
  await Promise.all(infos.map((info) => info.client.closeGracefully()));
}

async function readyAll(infos, code, count) {
  const waiters = infos.map((info) =>
    info.client.waitForNew(
      (m) => m.type === 'roomState' && m.roomId === code && m.phase === 'lobby' && m.members?.length === count && m.members.every((x) => x.ready),
      6_000,
      `${info.label} all ready`,
    ),
  );
  for (const info of infos) info.client.send({ type: 'ready', roomId: code, ready: true });
  await Promise.all(waiters);
}

async function startRound(infos, code, oldMatchId) {
  // 只把本次 startRoom 之后到达且属于本房间的 error 视为本次失败（尤其 START_FAILED），立即脱敏报错。
  const errorPred = (m) => !m.roomId || m.roomId === code;
  const countWait = infos[0].client.waitForNew(
    (m) => m.type === 'roomState' && m.roomId === code && m.phase === 'countdown',
    ROUND_START_TIMEOUT_MS,
    'countdown',
    { errorPred },
  );
  const fullWaits = infos.map((info) =>
    info.client.waitForNew(
      (m) => m.type === 'full' && (oldMatchId === undefined || m.matchId !== oldMatchId),
      ROUND_START_TIMEOUT_MS,
      `${info.label} full`,
      { errorPred },
    ),
  );
  infos[0].client.send({ type: 'start', roomId: code });
  // 所有等待一并进入 Promise.all：任一 error/超时立即 reject，其余 promise 仍被统一处理，避免未处理拒绝。
  const [countdown, ...fulls] = await Promise.all([countWait, ...fullWaits]);
  assert(Number.isFinite(countdown.countdownMs) && countdown.countdownMs > 0, '倒计时状态缺少 countdownMs');
  return fulls;
}

function validateFulls(infos, fulls, code, count, oldMatchId) {
  const matchId = fulls[0].matchId;
  assert(typeof matchId === 'string' && matchId.length > 0, 'full.matchId 缺失');
  if (oldMatchId !== undefined) assert(matchId !== oldMatchId, '再来一局应更换对局 ID');
  for (let i = 0; i < count; i++) {
    const full = fulls[i];
    const info = infos[i];
    assertEqual(full.type, 'full', `${info.label} full type`);
    assertEqual(full.matchId, matchId, `${info.label} 双端/多端 full matchId 一致`);
    assertEqual(full.roomId, code, `${info.label} full.roomId`);
    assertEqual(full.tick, -1, `${info.label} 初始 full tick 应为 -1`);
    assertEqual(full.phase, 'playing', `${info.label} full.phase`);
    assertEqual(full.you?.playerId, info.playerId, `${info.label} 本地 ID 来自 full.you.playerId`);
    assertEqual(full.you?.spectator, false, `${info.label} 非观战`);
    assert(Number.isFinite(full.layout?.seed) || Number.isFinite(full.layout?.mapSeed), `${info.label} 新地图应包含 seed/mapSeed`);
    assert(Number.isFinite(full.layout?.mapVersion), `${info.label} 新地图应包含数值 mapVersion`);
    assert(full.layout.entities.length > 50, `${info.label} 新地图实体数量异常`);
    assertEqual(full.layout.goldSpawns?.length, 3, `${info.label} 联机金箱应有 3 个落点`);
    assert(full.layout.initialSpawns?.length >= count, `${info.label} 出生点数量不足`);
    assertEqual(full.holes?.length, count, `${info.label} full 洞数量应等于席位数`);
    assertJsonEqual(full.layout, fulls[0].layout, `${info.label} 与 A 必须收到同一张新地图`);
    assertJsonEqual(full.seats, fulls[0].seats, `${info.label} 与 A 的席位信息一致`);
    assertJsonEqual(full.entities, fulls[0].entities, `${info.label} 与 A 的初始实体状态一致`);
    for (const other of infos) assert(full.holes.some((h) => h.id === other.playerId), `${info.label} full 洞 ID 应包含 ${other.label}`);
  }
  return matchId;
}

async function verifyInitialDelta(infos, matchId, code, count) {
  const logs = await Promise.all(
    infos.map((info) => waitDeltaCount(info.client, matchId, 1, 6_000, 'delta0')),
  );
  const firsts = logs.map((l) => l.firstDelta);
  for (let i = 0; i < count; i++) {
    const d0 = firsts[i];
    assertEqual(d0.tick, 0, `${infos[i].label} 初始 delta tick`);
    assertEqual(d0.baseTick, -1, `${infos[i].label} 初始 delta baseTick`);
    assertEqual(d0.roomId, code, `${infos[i].label} 初始 delta roomId`);
    assertEqual(d0.matchId, matchId, `${infos[i].label} 初始 delta matchId`);
    assertEqual(d0.holes?.length, count, `${infos[i].label} 初始 delta 洞数量`);
    assertJsonEqual(d0.holes, firsts[0].holes, `${infos[i].label} 与 A 初始 delta 洞状态一致`);
    for (const info of infos) assert(Number.isFinite(d0.acks?.[info.playerId]), `${infos[i].label} 初始 delta acks 缺少 ${info.label}`);
  }
  return firsts;
}

/** 长测约 20Hz 持续移动驱动器：正常移动、中途整段松手（零向量）、周期性换向；靠近边界时向城市中心回带。 */
function startLongDriver(infos, code, matchId, refClient, refMatchId) {
  const releaseWindows = [
    [480, 520], // ~24–26s 松手
    [1180, 1240], // ~59–62s 松手
    [1860, 1900], // ~93–95s 松手
  ];
  const state = {
    ticks: 0,
    releaseTicks: 0,
    sentByClient: infos.map(() => 0),
    turnsByClient: infos.map(() => 0),
    lastSeg: infos.map(() => -1),
    timer: null,
  };
  const tickFn = () => {
    const frame = Math.max(0, refClient.logFor(refMatchId).lastTick ?? 0);
    const released = releaseWindows.some(([a, b]) => frame >= a && frame < b);
    if (released) state.releaseTicks += 1;
    for (let i = 0; i < infos.length; i++) {
      const info = infos[i];
      const client = info.client;
      if (!client.ws || client.ws.readyState !== WebSocket.OPEN) continue;
      info.seq += 1;
      let mx = 0;
      let mz = 0;
      if (!released) {
        const h = client.logFor(matchId).latestHoles.get(info.playerId) ?? info.startHole;
        const seg = Math.floor(frame / 160); // 每 8 秒换一次方向
        if (seg !== state.lastSeg[i]) {
          state.lastSeg[i] = seg;
          state.turnsByClient[i] += 1;
        }
        const angle = (i * 2.399963 + seg * 1.7) % (Math.PI * 2);
        let dx = Math.cos(angle);
        let dz = Math.sin(angle);
        // 靠近边界或离城市中心较远时向中心回带，避免长期顶墙
        const cx = 5;
        const cz = 0;
        const nearEdge = h.x < -52 || h.x > 70 || h.z < -43 || h.z > 43 || Math.hypot(h.x - cx, h.z - cz) > 36;
        if (nearEdge) {
          const toC = normalize2(cx - h.x, cz - h.z);
          dx = dx * 0.25 + toC.x * 0.75;
          dz = dz * 0.25 + toC.z * 0.75;
        }
        const n = normalize2(dx, dz);
        mx = n.x;
        mz = n.z;
      }
      client.send({ type: 'input', roomId: code, matchId, seq: info.seq, moveX: mx, moveZ: mz });
      state.sentByClient[i] += 1;
    }
    state.ticks += 1;
  };
  state.timer = setInterval(tickFn, 50);
  return {
    state,
    stop() {
      if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
    },
  };
}

async function main() {
  armWatchdog();
  logLine(`[deploy-smoke] start mode=${LONG ? `long(真实约120s, ${CLIENT_COUNT} 客户端)` : 'short(2 客户端)'} target=${BASE} timeout=${GLOBAL_TIMEOUT_MS}ms`);
  const tStart = Date.now();
  await checkHttpAndAssets();

  const infos = [];
  for (let i = 0; i < CLIENT_COUNT; i++) {
    const client = new SmokeClient(LABELS[i]);
    await client.connect();
    infos.push({ client, label: LABELS[i], name: NAMES[i], welcome: null, playerId: null, roomId: null, seq: 0, startHole: null });
  }

  // 1) A 建房，其余客户端用中文昵称加入（仅昵称 + 房间码）
  const wA = infos[0].client.waitForNew((m) => m.type === 'welcome', 5_000, 'A welcome');
  infos[0].client.send({ type: 'createRoom', name: infos[0].name });
  const welcomeA = await wA;
  assertEqual(welcomeA.protocolVersion, 1, 'protocolVersion');
  assert(/^[A-Z0-9]{6}$/.test(welcomeA.roomId), '房间码应为 6 位');
  const code = welcomeA.roomId;
  activeRoomCode = code;
  infos[0].welcome = welcomeA;
  infos[0].playerId = welcomeA.playerId;
  infos[0].roomId = welcomeA.roomId;
  for (let i = 1; i < CLIENT_COUNT; i++) {
    const wb = infos[i].client.waitForNew((m) => m.type === 'welcome', 5_000, `${infos[i].label} welcome`);
    infos[i].client.send({ type: 'joinRoom', code, name: infos[i].name });
    const w = await wb;
    assertEqual(w.roomId, code, `${infos[i].label} 加入同一房间`);
    infos[i].welcome = w;
    infos[i].playerId = w.playerId;
    infos[i].roomId = w.roomId;
  }
  const ids = infos.map((x) => x.playerId);
  assertEqual(new Set(ids).size, CLIENT_COUNT, '所有客户端应获得不同 playerId');
  for (const info of infos) {
    const st = await info.client.waitFor(
      (m) => m.type === 'roomState' && m.roomId === code && m.members?.length === CLIENT_COUNT,
      6_000,
      `${info.label} roomState ${CLIENT_COUNT}`,
    );
    assertEqual(st.phase, 'lobby', `${info.label} lobby phase`);
    assertEqual(st.hostId, infos[0].playerId, `${info.label} 房主应为 A`);
    assert(st.members.every((m) => m.isAI === false), '大厅成员应全为真人');
    for (const other of infos) assert(st.members.some((m) => m.playerId === other.playerId && m.name === other.name), `${info.label} 成员列表缺少 ${other.name}`);
    const colors = new Set(st.members.map((m) => m.colorA));
    assertEqual(colors.size, CLIENT_COUNT, '每名玩家颜色应不同');
  }
  logLine(`[deploy-smoke] lobby ok: ${CLIENT_COUNT} 名中文昵称真人/房主/颜色分配 (room=${code.slice(0, 2)}**${code.slice(-1)})`);

  // 2) 全员准备 -> 房主开始 -> 倒计时 -> 所有客户端收到同一局 full
  await readyAll(infos, code, CLIENT_COUNT);
  const tStartRound1 = Date.now();
  const fulls1 = await startRound(infos, code, undefined);
  const matchId1 = validateFulls(infos, fulls1, code, CLIENT_COUNT, undefined);
  for (let i = 0; i < CLIENT_COUNT; i++) infos[i].startHole = fulls1[i].holes.find((h) => h.id === infos[i].playerId);
  logLine(
    `[deploy-smoke] 开局 full ok: ${CLIENT_COUNT} 客户端同图 match=${matchId1} mapVersion=${fulls1[0].layout.mapVersion} ` +
      `entities=${fulls1[0].layout.entities.length} gold=${fulls1[0].layout.goldSpawns.length} keys=${Object.keys(fulls1[0].layout.blockThemes ?? {}).length} ` +
      `(倒计时 ${((Date.now() - tStartRound1) / 1000).toFixed(1)}s)`,
  );

  // 3) 初始 delta（tick=0, baseTick=-1），所有客户端一致
  await verifyInitialDelta(infos, matchId1, code, CLIENT_COUNT);
  logLine(`[deploy-smoke] 初始 delta ok: ${CLIENT_COUNT} 客户端 tick=0 baseTick=-1 状态一致`);

  // 4) 真实输入与归属：A 驶向最近静态可吞小件；其余客户端同时以约 20Hz 向城市中心方向移动
  const target = pickStaticFoodTarget(fulls1[0], infos[0].playerId);
  const dirs = infos.map((info, i) =>
    i === 0 ? null : baseDirectionFromHole(info.startHole, i, CLIENT_COUNT),
  );
  const logA = infos[0].client.logFor(matchId1);
  let targetEvent = null;
  const steerDeadline = Date.now() + (LONG ? 15_000 : 11_000);
  let lastProgressAt = Date.now();
  let lastTargetDist = Math.hypot(target.x - infos[0].startHole.x, target.z - infos[0].startHole.z);
  while (Date.now() < steerDeadline) {
    for (let i = 0; i < CLIENT_COUNT; i++) {
      const info = infos[i];
      let mx;
      let mz;
      if (i === 0) {
        const holeNow = logA.latestHoles.get(info.playerId) ?? info.startHole;
        const dx = target.x - holeNow.x;
        const dz = target.z - holeNow.z;
        const distNow = Math.hypot(dx, dz);
        if (distNow < lastTargetDist - 0.25) {
          lastTargetDist = distNow;
          lastProgressAt = Date.now();
        }
        const n = normalize2(dx, dz);
        mx = n.x;
        mz = n.z;
        if (distNow < 0.05) {
          mx = 0;
          mz = 0;
        }
        if (Date.now() - lastProgressAt > 3_500) {
          const fallback = normalize2(-holeNow.x, -holeNow.z);
          mx = fallback.x;
          mz = fallback.z;
          lastProgressAt = Date.now();
        }
      } else {
        mx = dirs[i].x;
        mz = dirs[i].z;
      }
      info.seq += 1;
      info.client.send({ type: 'input', roomId: code, matchId: matchId1, seq: info.seq, moveX: mx, moveZ: mz });
    }
    await sleep(50);
    targetEvent = logA.events.find((ev) => ev.type === 'eat' && ev.holeId === infos[0].playerId && ev.entityId === target.id) ?? null;
    if (targetEvent) break;
  }
  assert(targetEvent, `A 未能在时限内通过真实输入收集目标 ${target.id}`);
  assertEqual(targetEvent.holeId, infos[0].playerId, '吞食事件应归属 A');
  assertEqual(targetEvent.entityId, target.id, '吞食事件实体');

  for (const info of infos) {
    info.seq += 1;
    info.client.send({ type: 'input', roomId: code, matchId: matchId1, seq: info.seq, moveX: 0, moveZ: 0 });
  }
  await sleep(80);
  const curTick = Math.max(...infos.map((info) => info.client.logFor(matchId1).lastTick ?? 0));
  const { tick: commonTick, snaps } = await waitCommonTick(infos, matchId1, curTick + 3, 6_000);
  for (let i = 1; i < CLIENT_COUNT; i++) {
    assertJsonEqual(snaps[i].holes, snaps[0].holes, `${infos[i].label} tick ${commonTick} 洞状态与 A 一致`);
    assertJsonEqual(snaps[i].acks, snaps[0].acks, `${infos[i].label} tick ${commonTick} acks 与 A 一致`);
  }
  const moved = infos.map((info) => {
    const h = snaps[0].holes[info.playerId];
    assert(h, `共同 tick 快照缺少 ${info.label} 的洞`);
    assert((snaps[0].acks[info.playerId] ?? 0) >= info.seq, `${info.label} 的输入序号未被正确处理`);
    return Math.hypot(h.x - info.startHole.x, h.z - info.startHole.z);
  });
  for (let i = 0; i < CLIENT_COUNT; i++) assert(moved[i] > 0.2, `${infos[i].label} 应通过输入实际移动（位移 ${moved[i].toFixed(2)}）`);
  assert(targetEvent.tick <= commonTick, '事件 tick 不应晚于共同快照 tick');
  const eventsA = logA.events.filter((ev) => ev.tick <= commonTick).map(eventSignature);
  for (let i = 1; i < CLIENT_COUNT; i++) {
    const log = infos[i].client.logFor(matchId1);
    assertJsonEqual(log.events.filter((ev) => ev.tick <= commonTick).map(eventSignature), eventsA, `${infos[i].label} 与 A 的事件流应一致`);
  }
  for (const info of infos) {
    const log = info.client.logFor(matchId1);
    const targetEvents = log.events.filter((ev) => ev.type === 'eat' && ev.entityId === target.id);
    assertEqual(targetEvents.length, 1, `${info.label} 应只收到一次目标结算`);
    assertEqual(targetEvents[0].holeId, infos[0].playerId, `${info.label} 看到的归属应为 A`);
    assertEqual(targetEvents[0].id, targetEvent.id, `${info.label} 目标事件 id 与 A 一致`);
  }
  logLine(
    `[deploy-smoke] 真实输入与归属 ok: A 吞 ${target.id} 事件 id=${targetEvent.id} 归属 A；` +
      `${CLIENT_COUNT} 端均移动(最小 ${Math.min(...moved).toFixed(1)})；tick ${commonTick} 多端状态/事件一致`,
  );

  if (!LONG) {
    await leaveAndClose(infos, code, matchId1);
    logLine(`[deploy-smoke] PASS short mode (${((Date.now() - tStart) / 1000).toFixed(1)}s)`);
    return;
  }

  // 5) 长测：约 20Hz 持续真实输入直至 120s 结束（含中途松手/换向），逐端记录与核对
  const resultWaits = infos.map((info) =>
    info.client.waitForNew((m) => m.type === 'result' && m.matchId === matchId1, 165_000, `${info.label} result`),
  );
  const driver = startLongDriver(infos, code, matchId1, infos[0].client, matchId1);
  activeDriver = driver;
  const resultMsgs = await Promise.all(resultWaits);
  driver.stop();
  activeDriver = null;
  await sleep(200);

  const logs = infos.map((info) => info.client.logFor(matchId1));
  for (let i = 0; i < CLIENT_COUNT; i++) {
    const log = logs[i];
    const label = infos[i].label;
    assertEqual(log.deltaCount, 2400, `${label} 应收到 2400 条差量`);
    assertEqual(log.lastTick, 2399, `${label} 最后 tick`);
    assertEqual(log.firstDelta.tick, 0, `${label} 首条 delta tick`);
    assertEqual(log.firstDelta.baseTick, -1, `${label} 首条 delta baseTick`);
    assertEqual(log.errors.length, 0, `${label} 差量序列异常: ${log.errors.slice(0, 3).join('; ')}`);
    assertJsonEqual(log.resultFromDelta, resultMsgs[0].result, `${label} 帧 2399 delta.result 应与 result 消息一致`);
    assertJsonEqual(resultMsgs[i].result, resultMsgs[0].result, `${label} 终局结算应与 A 完全一致`);
    assert(log.events.some((ev) => ev.type === 'roundEnd'), `${label} 事件流缺少 roundEnd`);
    assert(log.resultAt !== null && log.firstDeltaAt !== null, `${label} 缺少起止时间`);
  }
  assert(driver.state.ticks >= 1800, `输入驱动帧数过低（应接近 20Hz 持续发送），实际 ${driver.state.ticks}`);
  assert(driver.state.releaseTicks >= 30, `中途松手阶段驱动次数过低，实际 ${driver.state.releaseTicks}`);
  assert(
    driver.state.turnsByClient.every((n) => n >= 5),
    `部分客户端中途换向次数不足: ${driver.state.turnsByClient.join('/')}`,
  );
  const res0 = resultMsgs[0].result;
  assertEqual(res0.endedAtTick, 2399, '结算 endedAtTick');
  assertEqual(res0.durationFrames, 2400, '结算 durationFrames');
  assertEqual(res0.matchId, matchId1, '结算 matchId');
  assertEqual(res0.roomId, code, '结算 roomId');
  assert(Array.isArray(res0.ranking) && res0.ranking.length === CLIENT_COUNT, `结算应包含 ${CLIENT_COUNT} 名玩家`);
  for (const info of infos) assert(res0.ranking.some((r) => r.playerId === info.playerId), `结算缺少 ${info.label}`);
  assert(Array.isArray(res0.winners) && res0.winners.length >= 1, '结算缺少 winners');
  const events0 = logs[0].events.map(eventSignature);
  for (let i = 1; i < CLIENT_COUNT; i++) assertJsonEqual(logs[i].events.map(eventSignature), events0, `${infos[i].label} 整局事件流应与 A 一致`);
  const gameMs = Math.max(...logs.map((l) => (l.resultAt ?? 0) - (l.firstDeltaAt ?? 0)));
  assert(gameMs >= 115_000, `真实时间赛程异常偏短: ${gameMs}ms`);

  // 逐端应用层统计：字节 / 差量 / 确认(acks) / 起止时间 / 终局
  logLine(`[deploy-smoke] 长测终局一致 ok: ${CLIENT_COUNT} 端各 2400 条连续差量(0..2399)，真实耗时 ${(gameMs / 1000).toFixed(1)}s；逐端统计（应用层字节=该局 full+2400 delta+result，不含控制消息）:`);
  logLine('[deploy-smoke] client\tbytes\tdeltas\townAck\tsentInputs\tfirstDeltaAt\tresultAt\telapsedSec\trank\tscore\tchampion');
  for (let i = 0; i < CLIENT_COUNT; i++) {
    const info = infos[i];
    const log = logs[i];
    const ownAck = log.acks?.[info.playerId] ?? 0;
    const mine = res0.ranking.find((r) => r.playerId === info.playerId);
    assert(ownAck >= 1, `${info.label} 最终 acks 未记录到输入确认`);
    assert(ownAck <= info.seq, `${info.label} acks 超过已发送输入序号`);
    assert(
      ownAck >= Math.floor(info.seq * 0.9),
      `${info.label} 最终 acks 偏低：ownAck=${ownAck} sentInputs=${info.seq}（服务端未持续处理输入）`,
    );
    const elapsed = ((log.resultAt - log.firstDeltaAt) / 1000).toFixed(1);
    logLine(
      `[deploy-smoke] ${info.label}\t${log.bytesAtResult}\t${log.deltaCount}\t${ownAck}\t${info.seq}\t${new Date(log.firstDeltaAt).toISOString()}\t${new Date(log.resultAt).toISOString()}\t${elapsed}\t${mine.rank}\t${mine.score}\t${mine.champion ? 'yes' : 'no'}`,
    );
  }
  logLine(
    `[deploy-smoke] 长测输入驱动: 20Hz ticks=${driver.state.ticks} 中途松手 ticks=${driver.state.releaseTicks}，` +
      `换向次数(各端) ${driver.state.turnsByClient.join('/')}`,
  );

  // getResult 幂等
  const getResWait = infos[0].client.waitForNew((m) => m.type === 'result' && m.matchId === matchId1, 4_000, 'A getResult');
  infos[0].client.send({ type: 'getResult', roomId: code, matchId: matchId1 });
  const again = await getResWait;
  assertJsonEqual(again, resultMsgs[0], '重复 getResult 应返回同一份冻结结算');

  // 6) 原房再来一局：新局号/新地图、第二局所有客户端可操作
  const lobbyWaits = infos.map((info) =>
    info.client.waitForNew(
      (m) => m.type === 'roomState' && m.roomId === code && m.phase === 'lobby' && m.members?.length === CLIENT_COUNT,
      5_000,
      `${info.label} rematch lobby`,
    ),
  );
  infos[0].client.send({ type: 'rematch', roomId: code, matchId: matchId1 });
  const lobbies = await Promise.all(lobbyWaits);
  for (let i = 0; i < CLIENT_COUNT; i++) {
    const st = lobbies[i];
    assertEqual(st.phase, 'lobby', `${infos[i].label} 再来一局应回大厅`);
    assertEqual(st.hostId, infos[0].playerId, `${infos[i].label} 大厅房主`);
    assertEqual(st.matchId, null, `${infos[i].label} 大厅 matchId 应为 null`);
    for (const other of infos) assert(st.members.some((m) => m.playerId === other.playerId && m.name === other.name), `${infos[i].label} 再来一局应保留 ${other.name}`);
    assert(st.members.every((m) => m.ready === false), `${infos[i].label} 再来一局准备状态应清零`);
  }
  await readyAll(infos, code, CLIENT_COUNT);
  const fulls2 = await startRound(infos, code, matchId1);
  const matchId2 = validateFulls(infos, fulls2, code, CLIENT_COUNT, matchId1);
  const seed1 = fulls1[0].layout.mapSeed ?? fulls1[0].layout.seed;
  const seed2 = fulls2[0].layout.mapSeed ?? fulls2[0].layout.seed;
  assert(seed2 !== seed1, '再来一局应更换地图种子');
  assert(JSON.stringify(fulls2[0].layout.entities) !== JSON.stringify(fulls1[0].layout.entities), '再来一局地图几何应更新');
  for (let i = 0; i < CLIENT_COUNT; i++) {
    assertEqual(fulls2[i].you.playerId, infos[i].playerId, `${infos[i].label} 第二局保持原席位/ID`);
    assert(fulls2[i].holes.every((h) => h.score === 0 && h.alive === true), `${infos[i].label} 第二局初始状态应清空`);
    infos[i].startHole = fulls2[i].holes.find((h) => h.id === infos[i].playerId);
  }
  await verifyInitialDelta(infos, matchId2, code, CLIENT_COUNT);

  const dir2 = infos.map((info, i) => baseDirectionFromHole(info.startHole, i + 1, CLIENT_COUNT));
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < CLIENT_COUNT; i++) {
      infos[i].seq += 1;
      infos[i].client.send({ type: 'input', roomId: code, matchId: matchId2, seq: infos[i].seq, moveX: dir2[i].x, moveZ: dir2[i].z });
    }
    await sleep(80);
  }
  for (const info of infos) {
    info.seq += 1;
    info.client.send({ type: 'input', roomId: code, matchId: matchId2, seq: info.seq, moveX: 0, moveZ: 0 });
  }
  await sleep(80);
  const logs2 = infos.map((info) => info.client.logFor(matchId2));
  const curTick2 = Math.max(...logs2.map((l) => l.lastTick ?? 0));
  const { tick: tick2, snaps: snaps2 } = await waitCommonTick(infos, matchId2, curTick2 + 3, 6_000);
  for (let i = 1; i < CLIENT_COUNT; i++) {
    assertJsonEqual(snaps2[i].holes, snaps2[0].holes, `第二局 ${infos[i].label} tick ${tick2} 洞状态与 A 一致`);
    assertJsonEqual(snaps2[i].acks, snaps2[0].acks, `第二局 ${infos[i].label} tick ${tick2} acks 与 A 一致`);
  }
  const moved2 = infos.map((info) => {
    assert((snaps2[0].acks[info.playerId] ?? 0) >= info.seq, `第二局 ${info.label} 输入未被处理`);
    const h = snaps2[0].holes[info.playerId];
    return Math.hypot(h.x - info.startHole.x, h.z - info.startHole.z);
  });
  for (let i = 0; i < CLIENT_COUNT; i++) assert(moved2[i] > 0.2, `第二局 ${infos[i].label} 应可操作移动（位移 ${moved2[i].toFixed(2)}）`);
  logLine(
    `[deploy-smoke] 再来一局 ok: match ${matchId1} -> ${matchId2}，seed ${seed1} -> ${seed2}，` +
      `第二局 tick ${tick2} 全部 ${CLIENT_COUNT} 端可操作（最小位移 ${Math.min(...moved2).toFixed(1)}）`,
  );

  await leaveAndClose(infos, code, matchId2);
  logLine(`[deploy-smoke] PASS long mode (${CLIENT_COUNT} 客户端, ${((Date.now() - tStart) / 1000).toFixed(1)}s)`);
}

async function cleanupOnExit() {
  activeDriver?.stop();
  activeDriver = null;
  stopClientSockets();
  clients.clear();
  if (watchdog) clearTimeout(watchdog);
}

main()
  .then(async () => {
    if (finished) return;
    finished = true;
    await cleanupOnExit();
    process.exit(0);
  })
  .catch(async (err) => {
    if (finished) return;
    finished = true;
    console.error(`[deploy-smoke] FAIL: ${safeText(err?.message ?? err)}`);
    await cleanupOnExit();
    process.exit(1);
  });
