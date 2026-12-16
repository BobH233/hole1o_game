// Real end-to-end verification of the online friend-room flow through the PRODUCTION game entry,
// two separate browser contexts, real WebSocket + authoritative server.
//
//   node tests/online-e2e.mjs
//     → spawns a temporary server + Vite proxy on local ports, kills them afterwards.
//   ONLINE_E2E_URL=http://127.0.0.1:19246 node tests/online-e2e.mjs
//     → uses the already-running same-origin service at that URL; starts/kills NO extra processes.
//
// Optional: ONLINE_E2E_PORT (server, default 18260), ONLINE_E2E_VITE_PORT (vite, default 5210),
//           CHROME_PATH, ONLINE_E2E_SCREEN_DIR (default tests/online-e2e-screens).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.resolve(ROOT, process.env.ONLINE_E2E_SCREEN_DIR || 'tests/online-e2e-screens');
fs.mkdirSync(OUT, { recursive: true });

const EXTERNAL = (process.env.ONLINE_E2E_URL || '').replace(/\/+$/, '');
const SERVER_PORT = Number(process.env.ONLINE_E2E_PORT || 18260);
const VITE_PORT = Number(process.env.ONLINE_E2E_VITE_PORT || 5210);
const BASE = EXTERNAL || `http://127.0.0.1:${VITE_PORT}`;
const HEALTH = EXTERNAL ? `${BASE}/healthz` : `http://127.0.0.1:${SERVER_PORT}/healthz`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
async function waitUntil(fn, label, timeoutMs = 15000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`TIMEOUT waiting for ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

// ---------------------------------------------------------------------------
// Service bootstrap: external URL → reuse only; default → temporary server + Vite proxy
// ---------------------------------------------------------------------------
const procs = [];
function spawnProc(cmd, args, opts) {
  // detached → own process group so the whole tree (tsx loader, etc.) can be terminated reliably.
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', ...opts });
  let log = '';
  p.stdout.on('data', (d) => (log += String(d)));
  p.stderr.on('data', (d) => (log += String(d)));
  p.getLog = () => log;
  procs.push(p);
  return p;
}
function stopProcs() {
  for (const p of procs) {
    if (!p.pid) continue;
    try {
      if (process.platform !== 'win32') process.kill(-p.pid, 'SIGTERM');
      else p.kill('SIGTERM');
    } catch {
      try { p.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }
}
// Last-resort cleanup if the script exits abnormally (e.g. unhandled rejection). Never touches external services.
process.on('exit', () => { if (!EXTERNAL) stopProcs(); });
async function portResponding(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}
function gameUrl(roomCode = '') {
  return `${BASE}/?quality=high${roomCode ? `&room=${roomCode}` : ''}`;
}
async function health() {
  try {
    const r = await fetch(HEALTH, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

let browser = null;
try {
  if (!EXTERNAL) {
    if (await portResponding(`http://127.0.0.1:${SERVER_PORT}/healthz`) || await portResponding(`${BASE}/`)) {
      throw new Error(`temporary ports ${SERVER_PORT}/${VITE_PORT} are already serving something; refusing to reuse it. Set ONLINE_E2E_PORT / ONLINE_E2E_VITE_PORT, or use ONLINE_E2E_URL for an existing same-origin service.`);
    }
    const srvProc = spawnProc(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: path.join(ROOT, 'server'),
      env: { ...process.env, PORT: String(SERVER_PORT), HOST: '127.0.0.1', BALANCE_RECORD_DIR: 'off' },
    });
    await waitUntil(async () => {
      if (srvProc.exitCode !== null) throw new Error(`temporary server exited early (${srvProc.exitCode}):\n${srvProc.getLog()}`);
      return Boolean(await health());
    }, 'temporary server /healthz', 25000, 150);
    const viteProc = spawnProc(path.join(ROOT, 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'], {
      cwd: ROOT,
      env: { ...process.env, BH_WS_TARGET: `ws://127.0.0.1:${SERVER_PORT}` },
    });
    await waitUntil(async () => {
      if (viteProc.exitCode !== null) throw new Error(`temporary vite exited early (${viteProc.exitCode}):\n${viteProc.getLog()}`);
      return await portResponding(`${BASE}/`);
    }, 'temporary vite server', 30000, 150);
    console.log(`temporary server :${SERVER_PORT} + vite proxy :${VITE_PORT}`);
  } else {
    console.log(`using existing service at ${BASE} (no child processes started)`);
    await waitUntil(async () => {
      try { return (await fetch(`${BASE}/`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
    }, 'external ONLINE_E2E_URL', 15000, 200);
  }

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
  });

  async function newClient(name, contextOptions, pointerType) {
    const context = await browser.newContext({ ...contextOptions });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE }).catch(() => {});
    // Record raw server WebSocket frames (with the protocol's own matchId/tick) before any app script runs.
    await context.addInitScript(() => {
      window.__e2eWs = [];
      window.__e2eWsLife = [];
      window.__e2eWsSeq = 0;
      const NativeWS = window.WebSocket;
      class RecordedWS extends NativeWS {
        constructor(...args) {
          super(...args);
          this.__e2eId = ++window.__e2eWsSeq;
          window.__e2eWsLife.push({ id: this.__e2eId, event: 'created', url: String(args[0] ?? ''), t: performance.now() });
          this.addEventListener('open', () => window.__e2eWsLife.push({ id: this.__e2eId, event: 'open', t: performance.now() }));
          this.addEventListener('close', (ev) => window.__e2eWsLife.push({ id: this.__e2eId, event: 'close', code: ev.code, t: performance.now() }));
          this.addEventListener('message', (ev) => {
            try {
              const m = JSON.parse(ev.data);
              if (m && (m.type === 'delta' || m.type === 'full' || m.type === 'result')) {
                const rec = {
                  wsId: this.__e2eId, t: performance.now(), type: m.type, roomId: m.roomId ?? null,
                  matchId: m.matchId ?? m.result?.roundId ?? null, tick: m.tick ?? null, phase: m.phase ?? null,
                  lastEventId: m.lastEventId ?? null,
                };
                if (Array.isArray(m.events)) rec.events = m.events.map((e) => ({ id: e.id, type: e.type }));
                if (m.type === 'full' && Array.isArray(m.holes)) {
                  rec.holes = m.holes.map((h) => ({ id: h.id, score: h.score, alive: h.alive }));
                  rec.goldActive = Boolean(m.goldActive);
                  rec.goldPreviewCount = Array.isArray(m.goldPreview) ? m.goldPreview.length : 0;
                }
                if (m.result) rec.resultMatchId = m.result.roundId ?? null;
                window.__e2eWs.push(rec);
              }
            } catch { /* ignore non-JSON frames */ }
          });
        }
      }
      window.WebSocket = RecordedWS;
    });
    await context.addInitScript(() => {
      window.__e2eOverlaySeen = [];
      const scan = () => {
        const el = document.querySelector('.mp-reconnect');
        if (el) {
          const text = el.innerText.replace(/\s+/g, ' ');
          const last = window.__e2eOverlaySeen[window.__e2eOverlaySeen.length - 1];
          if (!last || !last.visible || last.text !== text) window.__e2eOverlaySeen.push({ t: performance.now(), visible: true, text: text.slice(0, 100) });
        }
      };
      const startObserver = () => {
        scan();
        new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      };
      if (document.documentElement) startObserver();
      else document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    return { name, context, page, errors, pointerType };
  }
  async function openGame(client, roomCode = '') {
    await client.page.goto(gameUrl(roomCode), { waitUntil: 'domcontentloaded' });
    await client.page.waitForFunction(() => window.__game?.appPhase === 'menu', null, { timeout: 15000 });
    await client.page.evaluate(() => document.fonts.ready);
    await client.page.waitForTimeout(350);
    await installRecorder(client.page);
  }
  async function installRecorder(page) {
    await page.evaluate(() => {
      const o = window.__game.online;
      window.__e2eEvents = [];
      window.__e2eNetEvents = [];
      window.__e2eStateLog = [];
      if (o.__e2eRec) return;
      o.__e2eRec = true;
      // Public subscription: LobbyUI is subscribed before us, so the DOM already reflects this state.
      o.subscribe((st) => {
        window.__e2eStateLog.push({
          t: performance.now(), connection: st.connection, phase: st.phase,
          roomCode: st.room?.code ?? null,
          reconnectOverlay: Boolean(document.querySelector('.mp-reconnect')),
          overlayHidden: (() => { const r = document.querySelector('.mp-lobby'); return r ? r.classList.contains('is-hidden') : null; })(),
        });
      });
      const orig = o.sampleDisplay.bind(o);
      // Keep the wire matchId from the raw WS frame that carried this tick; frameMatchId is only a cross-check.
      const wireMatchIdFor = (roundId, tick) => {
        const ws = window.__e2eWs || [];
        for (let i = ws.length - 1; i >= 0; i--) {
          const m = ws[i];
          if (m.tick === tick && (m.type === 'delta' || m.type === 'full') && m.matchId) return m.matchId;
        }
        return null;
      };
      o.sampleDisplay = (nowMs) => {
        const f = orig(nowMs);
        if (f) {
          if (f.events && f.events.length) {
            const wireId = wireMatchIdFor(f.roundId, f.tick);
            for (const e of f.events) {
              window.__e2eEvents.push(Object.assign({}, e, { matchId: wireId, frameMatchId: f.roundId, tick: f.tick }));
            }
          }
          if (f.netEvents && f.netEvents.length) {
            const wireId = wireMatchIdFor(f.roundId, f.tick);
            for (const e of f.netEvents) {
              window.__e2eNetEvents.push(Object.assign({}, e, { matchId: wireId, frameMatchId: f.roundId, tick: f.tick }));
            }
          }
        }
        return f;
      };
    });
  }
  // Inject the in-page pointer steering bot that drives the real InputController → OnlineSession path.
  async function installBot(client) {
    await client.page.evaluate(installBotInPage, client.pointerType);
  }
  const info = (client) => client.page.evaluate(() => window.__game.debug.onlineInfo());
  const auth = (client) => client.page.evaluate(() => {
    const v = window.__game.online.getAuthoritativeView();
    if (!v) return null;
    const self = v.holes[v.you.playerId];
    return {
      roomId: v.roomId, matchId: v.matchId, tick: v.tick, phase: v.phase,
      selfId: v.you.playerId, spectator: v.you.spectator,
      self: self ? {
        id: self.id, seat: self.seat, name: self.name, x: self.x, z: self.z, vx: self.vx, vz: self.vz, r: self.r, score: self.score,
        alive: self.alive, respawnAt: self.respawnAt, shieldUntil: self.shieldUntil,
        buildingsEaten: self.buildingsEaten, opponentsEaten: self.opponentsEaten, goldCrates: self.goldCrates,
      } : null,
      holes: Object.values(v.holes).map((h) => ({
        id: h.id, seat: h.seat, name: h.name, x: h.x, z: h.z, r: h.r, score: h.score, alive: h.alive,
        buildingsEaten: h.buildingsEaten, opponentsEaten: h.opponentsEaten, goldCrates: h.goldCrates, respawnAt: h.respawnAt, shieldUntil: h.shieldUntil,
      })),
      goldActive: v.goldActive,
      goldPreview: v.goldPreview,
      goldSpawns: v.layout.goldSpawns,
      houseIds: v.layout.entities.filter((d) => d.kind === 'house').map((d) => ({ id: d.id, x: d.x, z: d.z })),
      entities: {
        total: Object.keys(v.entities).length,
        active: Object.values(v.entities).filter((e) => e.active).length,
        gold: Object.keys(v.entities).filter((id) => id.startsWith('gold_')).map((id) => ({ id, active: v.entities[id].active, x: v.entities[id].x, z: v.entities[id].z })),
      },
    };
  });
  const hud = (client) => client.page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const app = q('#app');
    const onlineChip = q('#hud-online');
    const lobbyRoot = q('.mp-lobby');
    return {
      appClass: app?.className ?? '',
      bestLabel: q('#hud-best-label')?.textContent ?? '',
      best: q('#hud-best')?.textContent ?? '',
      onlineText: q('#hud-online-text')?.textContent ?? '',
      onlineDisplay: onlineChip ? getComputedStyle(onlineChip).display : 'none',
      hintDisplay: q('.hud-hint') ? getComputedStyle(q('.hud-hint')).display : 'none',
      rankMini: q('#hud-rank-mini')?.textContent ?? '',
      lbMini: q('.lb-mini b')?.textContent ?? '',
      lbRows: [...document.querySelectorAll('#lb-rows .lb-row')].map((r) => ({
        rank: r.dataset.rank ?? '', hole: r.dataset.hole ?? '', rankText: r.querySelector('.lb-rank')?.textContent ?? '',
        name: r.querySelector('.lb-name')?.textContent ?? '', hasInjectedBold: !!r.querySelector('.lb-name b'), hasInjectedElement: Boolean(r.querySelector('.lb-name b, .lb-name i')) || (r.querySelector('.lb-name')?.childElementCount ?? 0) > 0,
        score: r.querySelector('.lb-score')?.textContent ?? '', me: r.classList.contains('is-me'),
      })),
      badges: [...document.querySelectorAll('.event-badge')].map((e) => e.innerText.replace(/\s+/g, ' ')),
      respawnVisible: q('#respawn-banner') ? !q('#respawn-banner').classList.contains('is-hidden') : false,
      respawnText: q('#respawn-text')?.innerText.replace(/\s+/g, ' ') ?? '',
      respawnHasPenalty: !!q('.respawn-pen'),
      singlePauseVisible: q('#screen-pause') ? !q('#screen-pause').classList.contains('is-hidden') : false,
      onlinePauseVisible: q('#screen-online-pause') ? !q('#screen-online-pause').classList.contains('is-hidden') : false,
      resultVisible: !!q('.mp-result'),
      resultTitle: q('[data-result-title]')?.textContent ?? null,
      resultRows: [...document.querySelectorAll('.mp-res-row:not(.mp-res-head)')].map((r) => ({
        rank: r.dataset.rank ?? '', hole: r.dataset.resultHole ?? '', text: r.innerText.replace(/\s+/g, ' '),
        self: r.classList.contains('is-self'), champion: r.classList.contains('is-champion'), tied: r.classList.contains('is-tied'),
      })),
      entryVisible: !!q('.mp-entry'),
      lobbyRootHidden: lobbyRoot ? lobbyRoot.classList.contains('is-hidden') : true,
      menuHidden: q('#screen-menu')?.classList.contains('is-hidden') ?? false,
      hudHidden: q('#hud')?.classList.contains('is-hidden') ?? true,
      singleResultVisible: q('#screen-result') ? !q('#screen-result').classList.contains('is-hidden') : false,
    };
  });
  const eventsOf = (client, matchId) => client.page.evaluate((mid) => (window.__e2eEvents || []).filter((e) => e.matchId === mid), matchId);
  const netEventsOf = (client, matchId) => client.page.evaluate((mid) => (window.__e2eNetEvents || []).filter((e) => e.matchId === mid), matchId);
  async function waitPhase(client, phase, timeout = 12000) {
    await waitUntil(async () => (await info(client)).phase === phase, `${client.name} phase ${phase}`, timeout, 60);
  }
  async function waitLive(client, timeout = 10000) {
    await waitUntil(async () => (await info(client)).inLiveUi === true, `${client.name} live UI`, timeout, 60);
  }
  async function waitTick(client, tick, timeout = 60000) {
    await waitUntil(async () => {
      const a = await auth(client);
      return a && a.tick >= tick ? a : null;
    }, `${client.name} tick >= ${tick}`, timeout, 120);
  }
  const shot = async (client, name) => {
    await client.page.screenshot({ path: path.join(OUT, name) });
  };
  async function clickAction(client, action, timeout = 3000) {
    await client.page.click(`[data-action="${action}"]`, { timeout });
  }
  async function recordBaseline() {
    const h = await health();
    return h ? h.connections : null;
  }
  const inputState = (client) => client.page.evaluate(() => {
    const g = window.__game;
    const joy = document.getElementById('joystick');
    const down = new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true });
    const notPrevented = window.dispatchEvent(down);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true }));
    return {
      enabled: typeof g.input.isEnabled === 'function' ? g.input.isEnabled() : null,
      joystickHidden: joy ? joy.classList.contains('is-hidden') : true,
      arrowConsumed: !notPrevented,
    };
  });
  const probeCanvasJoystick = (client, pointerType) => client.page.evaluate((pt) => {
    const canvas = document.getElementById('game');
    const r = canvas.getBoundingClientRect();
    const pointerId = pt === 'touch' ? 41 : 42;
    const fire = (type, buttons, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId, pointerType: pt, button: 0, buttons, isPrimary: true,
    }));
    const x = r.left + r.width / 2;
    const y = r.top + r.height * 0.55;
    fire('pointerdown', 1, x, y);
    const joyAfterDown = !document.getElementById('joystick').classList.contains('is-hidden');
    fire('pointermove', 1, x + 44, y);
    const joyAfterMove = !document.getElementById('joystick').classList.contains('is-hidden');
    fire('pointerup', 0, x + 44, y);
    return { joyAfterDown, joyAfterMove, joyHiddenAfterUp: document.getElementById('joystick').classList.contains('is-hidden') };
  }, pointerType);
  async function moveOnlineTowardCenter(client, label) {
    const start = await auth(client);
    if (!start || !start.self || !start.self.alive) return { ok: false, reason: 'not alive', start };
    const target = await client.page.evaluate(() => {
      const v = window.__game.online.getAuthoritativeView();
      const h = v.holes[v.you.playerId];
      const b = v.layout.bounds;
      const cx = (b.minX + b.maxX) / 2;
      const cz = (b.minZ + b.maxZ) / 2;
      const dx = cx - h.x, dz = cz - h.z;
      const l = Math.hypot(dx, dz) || 1;
      const step = Math.min(2.5, l);
      return { x: h.x + (dx / l) * step, z: h.z + (dz / l) * step };
    });
    const bot = await client.page.evaluate(({ x, z }) => window.__e2eBot.moveTo(x, z, { stopDist: 0.55, timeout: 5000 }), target);
    await client.page.waitForTimeout(150);
    const after = await auth(client);
    const moved = after && after.self ? Math.hypot(after.self.x - start.self.x, after.self.z - start.self.z) : 0;
    return { ok: Boolean(bot && bot.ok) && moved > 0.5, moved, from: [start.self.x, start.self.z], to: after?.self ? [after.self.x, after.self.z] : null, target, bot, label };
  }

  // =========================================================================
  console.log('\n[E1] single-player default: no socket, menu entry button, invoke/first paint');
  const A = await newClient('host', { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 }, 'mouse');
  const B = await newClient('guest', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, 'touch');
  await openGame(A);
  const baselineConnections = await recordBaseline();
  ok((await A.page.locator('#btn-online').count()) === 1 && (await A.page.locator('#btn-online').isVisible()), 'main menu exposes a visible 好友对战 entry button without touching single-player layout');
  ok((await A.page.locator('#btn-online').innerText()).includes('好友对战'), 'online entry button is labelled 好友对战');
  await A.page.waitForTimeout(500);
  const connAfterIdle = await recordBaseline();
  if (baselineConnections !== null) ok(connAfterIdle === baselineConnections, 'opening the page for single-player opens no WebSocket connection', { baseline: baselineConnections, now: connAfterIdle });
  const idleA = await info(A);
  ok(idleA.phase === 'entry' && idleA.open === false && idleA.inLiveUi === false, 'online session stays idle until 好友对战 is chosen');
  await shot(A, '01-main-menu-online-entry.png');

  // =========================================================================
  console.log('\n[E2] host creates room from main menu; mobile invitation link joins; tagged literal nicknames & AI fill toggle');
  await A.page.click('#btn-online');
  await waitUntil(() => A.page.evaluate(() => window.__game.online.getViewState().phase === 'entry' && Boolean(document.querySelector('.mp-entry'))), 'host entry form', 4000, 50);
  const connEntry = await recordBaseline();
  if (baselineConnections !== null) ok(connEntry === baselineConnections, 'opening the lobby entry form still does not connect before submitting');
  await A.page.fill('[data-field="name"]', '<b>星河</b>');
  await clickAction(A, 'create');
  await waitPhase(A, 'lobby');
  await A.page.waitForTimeout(120);
  const roomCode = (await A.page.locator('[data-room-code]').innerText()).trim();
  ok(/^[A-Z0-9]{6}$/.test(roomCode), 'host creates a real 6-character friend room', roomCode);
  ok((await A.page.locator('.mp-member-name-text').first().innerText()) === '<b>星河</b>', 'lobby renders the nickname as literal plain text (no HTML injection)');
  await shot(A, '02-lobby-host.png');

  await openGame(B, roomCode);
  await waitUntil(() => B.page.evaluate(() => Boolean(document.querySelector('.mp-entry')) && document.querySelector('[data-field="code"]')?.value === new URLSearchParams(location.search).get('room')), 'guest invite form', 4000, 50);
  const inviteForm = await B.page.evaluate(() => ({
    title: document.querySelector('.mp-title')?.textContent,
    code: document.querySelector('[data-field="code"]')?.value,
    focused: document.activeElement?.dataset?.field,
    createVisible: !!document.querySelector('.mp-entry [data-action="create"]'),
    joinVisible: !!document.querySelector('.mp-entry [data-action="join"]'),
  }));
  ok(inviteForm.code === roomCode && inviteForm.title?.includes('加入好友') && inviteForm.joinVisible && !inviteForm.createVisible, 'invite link opens the join form with the room code prefilled', inviteForm);
  await shot(B, '03-invite-mobile.png');
  ok((await A.page.evaluate(() => window.__game.online.getViewState().profile.name)) === '<b>星河</b>', 'host profile keeps the raw nickname string');
  await B.page.fill('[data-field="name"]', '<i>月牙</i>');
  await clickAction(B, 'join');
  await waitPhase(B, 'lobby');
  const lobbyBoth = await Promise.all([A, B].map((c) => c.page.evaluate(() => {
    const s = window.__game.online.getViewState();
    return { code: s.room?.code, hostId: s.room?.hostId, selfId: s.room?.members.find((m) => m.isSelf)?.playerId, members: s.room?.members.map((m) => ({ id: m.playerId, name: m.name, self: m.isSelf, host: m.isHost, ready: m.ready, ai: m.isAi })) };
  })));
  ok(lobbyBoth[0].code === roomCode && lobbyBoth[1].code === roomCode && lobbyBoth[0].members.length === 2 && lobbyBoth[1].members.length === 2, 'both browsers are in the same two-human room', lobbyBoth);
  ok(lobbyBoth[0].hostId === lobbyBoth[0].selfId && lobbyBoth[1].hostId === lobbyBoth[0].selfId && lobbyBoth[0].selfId !== lobbyBoth[1].selfId, 'host role and distinct player ids are consistent on both clients');
  const expectedNames = ['<b>星河</b>', '<i>月牙</i>'];
  ok(lobbyBoth.every((l) => l.members.length === 2 && expectedNames.every((n) => l.members.filter((m) => m.name === n).length === 1)), 'both seats keep their distinct tagged nicknames literally (with angle brackets)', lobbyBoth.map((l) => l.members));
  const selfRows = await Promise.all([A, B].map((c) => c.page.evaluate(() => {
    const rows = [...document.querySelectorAll('.mp-lobby .mp-member.is-self')];
    const nameEl = rows[0]?.querySelector('.mp-member-name-text');
    return { count: rows.length, id: rows[0]?.dataset.member ?? null, pid: window.__game.online.getViewState().room?.members.find((m) => m.isSelf)?.playerId ?? null, nameShown: nameEl?.textContent ?? null, injected: Boolean(rows[0]?.querySelector('.mp-member-name-text b, .mp-member-name-text i')) || (nameEl?.childElementCount ?? 0) > 0 };
  })));
  ok(selfRows.every((r, i) => r.count === 1 && r.id === r.pid && r.nameShown === expectedNames[i] && !r.injected), 'distinct tagged-nickname seats: each client marks its own seat is-self by playerId and renders its own name literally', selfRows);
  ok(selfRows[0].id === lobbyBoth[0].selfId && selfRows[1].id === lobbyBoth[1].selfId && selfRows[0].id !== selfRows[1].id && selfRows[0].nameShown !== selfRows[1].nameShown, 'each self seat id matches its own playerId, differs from the other player and keeps its distinct literal name', selfRows.map((r) => ({ id: r.id, name: r.nameShown })));
  await clickAction(A, 'toggle-ai');
  await waitUntil(() => A.page.evaluate(() => window.__game.online.getViewState().room?.aiFill === true && Boolean(document.querySelector('.mp-seat-ai'))), 'AI fill on', 3000, 50);
  ok((await A.page.locator('.mp-seat-ai').innerText()).includes('8'), 'host AI-fill toggle previews filling up to 8 seats');
  await clickAction(A, 'toggle-ai');
  await waitUntil(() => A.page.evaluate(() => window.__game.online.getViewState().room?.aiFill === false), 'AI fill off', 3000, 50);
  ok((await A.page.evaluate(() => window.__game.online.getViewState().room?.members.length)) === 2, 'AI-fill toggled back off keeps the two-human room');

  // =========================================================================
  console.log('\n[E3] ready → 3s countdown → authoritative round start');
  await clickAction(A, 'ready');
  await clickAction(B, 'ready');
  await waitUntil(async () => {
    const r = await A.page.evaluate(() => window.__game.online.getViewState().room?.members.filter((m) => !m.isAi).every((m) => m.ready));
    return r === true;
  }, 'both ready', 4000, 50);
  await A.page.waitForTimeout(120);
  await clickAction(A, 'start');
  await waitPhase(A, 'countdown', 4000);
  await waitPhase(B, 'countdown', 4000);
  await shot(A, '04-countdown-host.png');
  await waitPhase(A, 'playing', 8000);
  await waitPhase(B, 'playing', 8000);
  await waitLive(A, 6000);
  await waitLive(B, 6000);
  await installRecorder(B.page);

  // =========================================================================
  console.log('\n[E4] opening assertions: shared layout, local identity, different viewpoints, tied ranks, isolated single-player state');
  // Snapshot the kickoff HUD immediately (before any frame delay / input) so the 0-0 tie assertions see the true start.
  const a0 = await auth(A);
  const b0 = await auth(B);
  const infoA0 = await info(A);
  const infoB0 = await info(B);
  const hudA0 = await hud(A);
  const hudB0 = await hud(B);
  ok(a0.matchId === b0.matchId && a0.roomId === roomCode && a0.matchId && b0.matchId === a0.matchId, 'both clients share the same roomId and matchId', { a: a0.matchId, b: b0.matchId });
  ok(a0.selfId === infoA0.selfId && b0.selfId === infoB0.selfId && a0.selfId !== b0.selfId && a0.selfId !== 'player' && b0.selfId !== 'player', 'each client resolves its own local hole id from the server (never the literal player)', { a: a0.selfId, b: b0.selfId });
  ok(a0.self.seat !== b0.self.seat && a0.holes.length === 2 && b0.holes.length === 2 && a0.holes.every((h) => b0.holes.some((o) => o.id === h.id && o.seat === h.seat && o.name === h.name && o.score === h.score)), 'both clients agree on 2 seats, names, seats and scores');
  ok(a0.self.x === b0.holes.find((h) => h.id === a0.selfId).x && a0.self.z === b0.holes.find((h) => h.id === a0.selfId).z, 'remote client receives the same authoritative position for the other player');
  const sampleOnlineMap = (client) => client.page.evaluate(() => {
    const v = window.__game.online.getAuthoritativeView();
    const audit = window.__game.renderer.getDebugAudit();
    const defs = v.layout.entities.map((d) => ({ id: d.id, active: Boolean(v.entities[d.id]?.active) }));
    const expected = [];
    const skippedInactiveRebuild = [];
    const hiddenOrdinary = [];
    for (const d of defs) {
      const rebuild = d.id.startsWith('rebuild_');
      if (rebuild && !d.active) skippedInactiveRebuild.push(d.id);
      else expected.push(d.id);
      if (!rebuild && !d.active) hiddenOrdinary.push(d.id);
    }
    expected.sort();
    skippedInactiveRebuild.sort();
    hiddenOrdinary.sort();
    const actual = audit.viewIds.slice().sort();
    const expectedSet = new Set(expected);
    const actualSet = new Set(actual);
    return {
      seed: window.__game.debug.onlineInfo().mapSeed,
      version: window.__game.debug.onlineInfo().mapVersion,
      layout: window.__game.debug.onlineRenderLayoutSeed(),
      audit,
      layoutCount: v.layout.entities.length,
      entityStateCount: Object.keys(v.entities).length,
      viewAudit: {
        expectedCount: expected.length,
        actualCount: actual.length,
        expected,
        actual,
        skippedInactiveRebuild,
        hiddenOrdinaryCount: hiddenOrdinary.length,
        missing: expected.filter((id) => !actualSet.has(id)),
        extra: actual.filter((id) => !expectedSet.has(id)),
        skippedWithViews: skippedInactiveRebuild.filter((id) => actualSet.has(id)),
        hiddenOrdinaryMissing: hiddenOrdinary.filter((id) => !actualSet.has(id)),
        uniqueActual: actualSet.size === actual.length,
        exact: actual.length === expected.length && actual.every((id, i) => id === expected[i]),
      },
    };
  });
  const mapA = await sampleOnlineMap(A);
  const mapB = await sampleOnlineMap(B);
  ok(mapA.seed === mapB.seed && mapA.seed > 0 && mapA.version === 3 && mapB.version === 3, 'both renderers use the same server map seed + mapVersion v3', { seed: mapA.seed, a: mapA.version, b: mapB.version });
  const mapExact = (m) =>
    m.layout.entities === m.layoutCount &&
    m.viewAudit.exact &&
    m.viewAudit.uniqueActual &&
    m.viewAudit.missing.length === 0 &&
    m.viewAudit.extra.length === 0 &&
    m.viewAudit.skippedInactiveRebuild.length > 0 &&
    m.viewAudit.skippedWithViews.length === 0 &&
    m.viewAudit.hiddenOrdinaryMissing.length === 0 &&
    m.viewAudit.expectedCount + m.viewAudit.skippedInactiveRebuild.length === m.layoutCount &&
    !m.audit.viewIds.some((id) => m.viewAudit.skippedInactiveRebuild.includes(id));
  ok(
    mapExact(mapA) &&
      mapExact(mapB) &&
      JSON.stringify(mapA.viewAudit.expected) === JSON.stringify(mapB.viewAudit.expected) &&
      JSON.stringify(mapA.viewAudit.actual) === JSON.stringify(mapB.viewAudit.actual) &&
      JSON.stringify(mapA.viewAudit.skippedInactiveRebuild) === JSON.stringify(mapB.viewAudit.skippedInactiveRebuild) &&
      mapA.audit.objectsChildren === mapA.viewAudit.expectedCount + mapA.audit.pickupIds.length + 1 &&
      mapB.audit.objectsChildren === mapB.viewAudit.expectedCount + mapB.audit.pickupIds.length + 1 &&
      mapA.audit.objectsChildren === mapB.audit.objectsChildren &&
      JSON.stringify(mapA.audit.pickupIds) === JSON.stringify(mapB.audit.pickupIds),
    'online renderers on both clients skip only inactive rebuild definitions, model every ordinary (including hidden) entity exactly once and keep matching object counts',
    {
      server: mapA.layoutCount,
      expectedViews: mapA.viewAudit.expectedCount,
      viewsA: mapA.viewAudit.actualCount,
      viewsB: mapB.viewAudit.actualCount,
      skippedInactiveRebuild: mapA.viewAudit.skippedInactiveRebuild.length,
      hiddenOrdinary: mapA.viewAudit.hiddenOrdinaryCount,
      childrenA: mapA.audit.objectsChildren,
      childrenB: mapB.audit.objectsChildren,
      missingA: mapA.viewAudit.missing,
      extraA: mapA.viewAudit.extra,
      skippedWithViewsA: mapA.viewAudit.skippedWithViews,
      missingB: mapB.viewAudit.missing,
      extraB: mapB.viewAudit.extra,
      skippedWithViewsB: mapB.viewAudit.skippedWithViews,
    },
  );
  ok(JSON.stringify(mapA.layout.goldIds) === JSON.stringify(['gold_01', 'gold_02', 'gold_03']) && mapA.audit.viewIds.includes('gold_01') && mapA.audit.viewIds.includes('gold_02') && mapA.audit.viewIds.includes('gold_03') && !mapA.audit.viewIds.some((id) => id.startsWith('cargo_') || id.startsWith('drop_')), 'online scene uses the server 3-gold set and contains no single-player cargo/drop entities');
  ok(mapA.audit.lateMarkers === 0 && mapB.audit.lateMarkers === 0, 'single-player late-drop cargo markers are not created in online rounds');
  ok(hudA0.bestLabel === '房间' && hudA0.best === roomCode && hudB0.bestLabel === '房间' && hudB0.best === roomCode, 'online score card shows the room code instead of local best records on both clients', { a: [hudA0.bestLabel, hudA0.best], b: [hudB0.bestLabel, hudB0.best] });
  ok(!hudA0.onlineText.includes(roomCode) && !hudB0.onlineText.includes(roomCode) && /\d+\s*ms/.test(hudA0.onlineText) && /\d+\s*ms/.test(hudB0.onlineText) && hudA0.onlineDisplay !== 'none' && hudB0.onlineDisplay !== 'none', 'network chip right below the ranking card keeps only lamp + latency (room code is not repeated)', { a: hudA0.onlineText, b: hudB0.onlineText });
  ok(hudA0.hintDisplay === 'none' && hudB0.hintDisplay === 'none' && hudA0.appClass.includes('is-online'), 'online HUD replaces the offline key hint and marks the app as online');
  ok(hudA0.rankMini === '第 1 名' && hudB0.lbMini === '第 1 名' && hudA0.lbRows.length === 2 && hudB0.lbRows.length === 2, 'at 0-0 kickoff both clients show 第 1 名 and two leaderboard rows', { aMini: hudA0.rankMini, bMini: hudB0.lbMini, aScores: a0.holes.map((h) => h.score), bScores: b0.holes.map((h) => h.score), aRows: hudA0.lbRows, bRows: hudB0.lbRows });
  ok(hudA0.lbRows.every((r) => r.rank === '1' && r.rankText === '1' && r.score === '0') && hudB0.lbRows.every((r) => r.rank === '1' && r.rankText === '1' && r.score === '0'), 'all tied 0-point players share rank 1 on both clients (competition ranking)', { a: hudA0.lbRows, b: hudB0.lbRows });
  const seatOrder = a0.holes.slice().sort((x, y) => x.seat - y.seat).map((h) => h.id);
  ok(hudA0.lbRows.map((r) => r.hole).join(',') === seatOrder.join(',') && hudB0.lbRows.map((r) => r.hole).join(',') === seatOrder.join(','), 'tie ordering follows the server seat order on both clients (not local-first)', { seatOrder, a: hudA0.lbRows.map((r) => r.hole), b: hudB0.lbRows.map((r) => r.hole) });
  ok(hudA0.lbRows.find((r) => r.me)?.hole === a0.selfId && hudB0.lbRows.find((r) => r.me)?.hole === b0.selfId, 'each client highlights only its own row in the leaderboard');
  const literalLeaderboard = (rows) => rows.filter((r) => !r.hasInjectedBold && !r.hasInjectedElement).map((r) => r.name);
  const lbNamesA0 = literalLeaderboard(hudA0.lbRows);
  const lbNamesB0 = literalLeaderboard(hudB0.lbRows);
  ok(lbNamesA0.some((n) => n.includes('<b>星河</b>')) && lbNamesA0.some((n) => n.includes('<i>月牙</i>')) && lbNamesB0.some((n) => n.includes('<b>星河</b>')) && lbNamesB0.some((n) => n.includes('<i>月牙</i>')), 'both tagged nicknames stay plain text in both leaderboards (no <b>/<i> element injected)', { a: hudA0.lbRows, b: hudB0.lbRows });
  await installBot(A);
  await installBot(B);
  await A.page.waitForTimeout(450);
  const camA = await A.page.evaluate(() => window.__game.renderer.getCameraInfo());
  const camB = await B.page.evaluate(() => window.__game.renderer.getCameraInfo());
  ok(Math.hypot(camA.focusX - a0.self.x, camA.focusZ - a0.self.z) < 6 && Math.hypot(camB.focusX - b0.self.x, camB.focusZ - b0.self.z) < 6, 'camera focus follows each local hole independently', { camA: [camA.focusX, camA.focusZ], a: [a0.self.x, a0.self.z], camB: [camB.focusX, camB.focusZ], b: [b0.self.x, b0.self.z] });
  ok(Math.hypot(camA.focusX - camB.focusX, camA.focusZ - camB.focusZ) > 5, 'two clients render different viewpoints of the same city', { camA: [camA.focusX, camA.focusZ], camB: [camB.focusX, camB.focusZ] });
  const frozen0 = await A.page.evaluate(() => ({ now: window.__game.sim.state.now, roundId: window.__game.sim.state.roundId, phase: window.__game.sim.state.phase, records: localStorage.getItem('blackhole_records_v2') }));
  await A.page.waitForTimeout(650);
  const frozen1 = await A.page.evaluate(() => ({ now: window.__game.sim.state.now, roundId: window.__game.sim.state.roundId, phase: window.__game.sim.state.phase, records: localStorage.getItem('blackhole_records_v2') }));
  ok(frozen0.now === frozen1.now && frozen0.roundId === frozen1.roundId && frozen1.phase === 'ready', 'online round never steps or resets the local single-player Simulation', { before: frozen0, after: frozen1 });
  ok(frozen1.records === null || frozen1.records === frozen0.records, 'online round does not write single-player records');
  ok(hudA0.singleResultVisible === false && hudA0.resultVisible === false && hudA0.hudHidden === false, 'online live HUD replaces single-player result overlays');
  await shot(A, '05-online-host-playing.png');
  await shot(B, '06-online-guest-mobile.png');

  // =========================================================================
  console.log('\n[E5] real movement growth → host swallows guest → refresh during death restores neutral respawn + shield');
  // Both men move under real PointerEvent steering through InputController → OnlineSession → server.
  const aGrow = await A.page.evaluate(() => window.__e2eBot.eatStatic({ minR: 1.2, timeout: 30000 }));
  ok(aGrow.ok && aGrow.r >= 1.2, 'host grows past 1.2 by steering with real pointer input and eating city items', aGrow);
  const aMoveStart = await auth(A);
  for (const c of [A, B]) {
    await c.page.evaluate(() => {
      const audio = window.__game.audio;
      if (audio.__e2eHoleEatWrapped) return;
      audio.__e2eHoleEatWrapped = true;
      window.__e2eHoleEatCalls = [];
      const orig = audio.holeEat.bind(audio);
      audio.holeEat = (playerAte, victim) => {
        window.__e2eHoleEatCalls.push({ playerAte, victim });
        return orig(playerAte, victim);
      };
    });
  }
  // Steer host to the stationary mobile guest (remote hole position comes from the shared authoritative view).
  const bPos = (await auth(B)).self;
  const killPromise = A.page.evaluate(({ x, z }) => window.__e2eBot.moveTo(x, z, { stopDist: 0.35, timeout: 14000 }), { x: bPos.x, z: bPos.z })
    .catch((err) => ({ ok: false, aborted: String(err?.message ?? err) }));
  // Detect the death event on the mobile guest as early as possible.
  const deathInfo = await waitUntil(async () => {
    const i = await info(B);
    if (i.selfAlive === false) return i;
    return null;
  }, 'guest is swallowed', 16000, 40);
  const bBeforeDeath = await auth(A);
  const scoreBeforeKill = aMoveStart.self.score;
  ok(deathInfo.selfAlive === false, 'host moving into the stationary guest swallows it (server authoritative death)', { hostR: aMoveStart.self.r, guestAlive: deathInfo.selfAlive });
  const aAfterKill = await auth(A);
  const killEventsA = await waitUntil(async () => {
    const evs = (await eventsOf(A, a0.matchId)).filter((e) => e.type === 'holeEat');
    return evs.length > 0 ? evs : null;
  }, 'host receives its holeEat event', 4000, 40);
  const killEventsB = await waitUntil(async () => {
    const evs = (await eventsOf(B, a0.matchId)).filter((e) => e.type === 'holeEat');
    return evs.length > 0 ? evs : null;
  }, 'guest receives the holeEat event', 4000, 40);
  await A.page.waitForTimeout(180);
  const allKillsA = (await eventsOf(A, a0.matchId)).filter((e) => e.type === 'holeEat');
  const allKillsB = (await eventsOf(B, a0.matchId)).filter((e) => e.type === 'holeEat');
  ok(allKillsA.length === 1 && allKillsB.length === 1, 'exactly one authoritative holeEat reaches each client for this swallow', { a: allKillsA.length, b: allKillsB.length });
  const killA = allKillsA[0], killB = allKillsB[0];
  ok(killA.eaterId === a0.selfId && killA.victimId === b0.selfId && killB.eaterId === a0.selfId && killB.victimId === b0.selfId, 'both clients agree on eater (host) and victim (guest)', { a: killA, b: killB });
  ok(killA.points === 260 && killB.points === 260 && killA.multiplier === 1 && killB.multiplier === 1 && killA.combo === 0 && killB.combo === 0, 'the opponent-swallow event itself awards a flat +260 (multiplier 1, combo 0), independent of other food eaten along the chase', { a: { points: killA.points, multiplier: killA.multiplier, combo: killA.combo }, b: { points: killB.points, multiplier: killB.multiplier, combo: killB.combo } });
  ok(aAfterKill.self.opponentsEaten === aMoveStart.self.opponentsEaten + 1 && aAfterKill.self.score >= scoreBeforeKill + 260, 'host opponent counter increments and score gains at least the flat +260 (other pickups along the chase may add more)', { before: scoreBeforeKill, after: aAfterKill.self.score, opponents: aAfterKill.self.opponentsEaten });
  ok(killEventsA.length >= 1 && killEventsB.length >= 1, 'holeEat is observed in the live event stream of both clients');
  const holeEatAudio = await Promise.all([A, B].map((c) => c.page.evaluate(() => window.__e2eHoleEatCalls || [])));
  ok(holeEatAudio[0].length === 1 && holeEatAudio[0][0].playerAte === true && holeEatAudio[0][0].victim === false, 'online eater (host) plays holeEat as eater only: second arg is victimIsSelf=false even though the victim is another human', holeEatAudio[0]);
  ok(holeEatAudio[1].length === 1 && holeEatAudio[1][0].playerAte === false && holeEatAudio[1][0].victim === true, 'online victim (guest) plays holeEat as self-victim/death: second arg is victimIsSelf=true', holeEatAudio[1]);
  const guestScoreAfterDeath = (await auth(B)).self.score;
  // Refresh the mobile page during death: no playerDeath replay; server full snapshot must rebuild a neutral countdown.
  await B.page.reload({ waitUntil: 'domcontentloaded' });
  await B.page.waitForFunction(() => window.__game?.online !== undefined, null, { timeout: 12000 });
  await installRecorder(B.page);
  await waitUntil(async () => {
    const i = await info(B).catch(() => null);
    return i && i.inLiveUi === true && i.selfAlive === false ? i : null;
  }, 'refreshed guest restored into the same dead state', 8000, 50);
  const reviveSnapshot = await info(B);
  ok(reviveSnapshot.matchId === a0.matchId && reviveSnapshot.selfId === b0.selfId && reviveSnapshot.selfSeat === b0.self.seat, 'refresh during death reconnects to the same match/seat/player identity', reviveSnapshot);
  const respawnUi = await hud(B);
  ok(respawnUi.respawnVisible && respawnUi.respawnText.includes('重生') && !respawnUi.respawnText.includes('吞掉') && !respawnUi.respawnHasPenalty && !respawnUi.respawnText.includes('星河') && !respawnUi.respawnText.includes('月牙'), 'refresh/full reconnect during death rebuilds a neutral respawn countdown (no invented killer or penalty)', respawnUi.respawnText);
  await shot(B, '07-online-guest-respawn-neutral.png');
  const respawnedGuest = await waitUntil(async () => {
    const a = await auth(B);
    return a && a.self.alive ? a : null;
  }, 'guest respawns', 5000, 50);
  const guestAfterRespawn = await auth(B);
  ok(guestAfterRespawn.self.alive && guestAfterRespawn.self.score === guestScoreAfterDeath && Math.abs(guestAfterRespawn.self.r - Math.max(0.92, 0.92 * 0.85)) < 0.03 && guestAfterRespawn.self.respawnAt === 0, 'guest respawns after 3s with preserved score and reset respawn state', { score: guestAfterRespawn.self.score, r: guestAfterRespawn.self.r });
  ok(guestAfterRespawn.self.shieldUntil > guestAfterRespawn.tick, 'respawned guest is protected (shield frame window active)', { shieldUntil: guestAfterRespawn.self.shieldUntil, tick: guestAfterRespawn.tick });
  await waitUntil(async () => {
    const h = await hud(B);
    return !h.respawnVisible;
  }, 'neutral respawn banner clears after respawn', 3000, 50);
  ok((await hud(B)).singleResultVisible === false && (await hud(B)).hudHidden === false, 'guest returns to live HUD after respawn with no single-player result overlay');
  const guestLocalNow = guestAfterRespawn.self;
  const camSettled = await waitUntil(async () => {
    const s = await B.page.evaluate(() => {
      const v = window.__game.online.getAuthoritativeView();
      const h = v.holes[v.you.playerId];
      const c = window.__game.renderer.getCameraInfo();
      return { dist: Math.hypot(c.focusX - h.x, c.focusZ - h.z), cam: [c.focusX, c.focusZ], hole: [h.x, h.z] };
    });
    return s.dist < 7 ? s : null;
  }, 'camera converges on the respawned local hole', 6000, 80);
  ok(camSettled.dist < 7, 'after respawn the camera follows the respawned local hole (not a stale death point)', { settled: camSettled, respawnHole: [guestLocalNow.x, guestLocalNow.z] });
  await installBot(B); // page reload rebuilt window
  await A.page.evaluate(() => { window.__e2eBot.release(); });
  await killPromise.catch(() => {});
  const revivedUi = await hud(B);
  ok(!revivedUi.onlineText.includes('房间') && /ms/.test(revivedUi.onlineText), 'after reconnect the chip right below the ranking card still shows only connection/latency', revivedUi.onlineText);

  // =========================================================================
  console.log('\n[E6] both grow to building scale and race for the same house (one disappearance, one award)');
  console.log(`  (growing both players in parallel, tick ${(await auth(A)).tick})`);
  const [growA, growB] = await Promise.all([
    A.page.evaluate(() => window.__e2eBot.eatStatic({ minR: 2.36, timeout: 52000 })),
    B.page.evaluate(() => window.__e2eBot.eatStatic({ minR: 2.36, timeout: 52000 })),
  ]);
  ok(growA.ok && growA.r >= 2.36, 'host reaches building-eating size (r ≥ 2.36)', growA);
  ok(growB.ok && growB.r >= 2.36, 'respawned guest also grows to building-eating size with real inputs', growB);
  console.log(`  (both at building scale, tick ${(await auth(A)).tick})`);
  const preRace = await auth(A);
  const houseChoice = await A.page.evaluate(() => {
    const v = window.__game.online.getAuthoritativeView();
    const ids = Object.values(v.holes).map((h) => ({ id: h.id, x: h.x, z: h.z }));
    const houses = v.layout.entities.filter((d) => d.kind === 'house' && v.entities[d.id]?.active);
    let best = null;
    for (const h of houses) {
      const score = ids.reduce((s, p) => s + Math.hypot(h.x - p.x, h.z - p.z), 0);
      if (!best || score < best.score) best = { id: h.id, x: h.x, z: h.z, score };
    }
    return best;
  });
  ok(!!houseChoice, 'an active shared house exists for the contention test', houseChoice);
  const beforeHouseEvents = await Promise.all([A, B].map((c) => eventsOf(c, a0.matchId)));
  const raceA = A.page.evaluate(({ id }) => window.__e2eBot.moveToEntity(id, { timeout: 16000 }), { id: houseChoice.id });
  const raceB = B.page.evaluate(({ id }) => window.__e2eBot.moveToEntity(id, { timeout: 16000 }), { id: houseChoice.id });
  await Promise.allSettled([raceA, raceB]);
  await waitUntil(async () => {
    const [va, vb] = await Promise.all([auth(A), auth(B)]);
    const ea = (await A.page.evaluate((id) => window.__game.online.getAuthoritativeView().entities[id]?.active, houseChoice.id));
    const eb = (await B.page.evaluate((id) => window.__game.online.getAuthoritativeView().entities[id]?.active, houseChoice.id));
    return ea === false && eb === false && va && vb;
  }, 'shared house disappears on both clients', 6000, 80);
  await A.page.waitForTimeout(260);
  const afterHouseEvents = await Promise.all([A, B].map((c) => eventsOf(c, a0.matchId)));
  const houseEatsOn = (list) => list.filter((e) => e.type === 'eat' && e.entityId === houseChoice.id);
  const houseEatA = houseEatsOn(afterHouseEvents[0]);
  const houseEatB = houseEatsOn(afterHouseEvents[1]);
  const preA = beforeHouseEvents[0].filter((e) => e.type === 'eat' && e.entityId === houseChoice.id).length;
  const preB = beforeHouseEvents[1].filter((e) => e.type === 'eat' && e.entityId === houseChoice.id).length;
  ok(houseEatA.length === 1 && houseEatB.length === 1 && preA === 0 && preB === 0, 'the same house is eaten exactly once in the event stream of BOTH clients (no duplicate reward)', { a: houseEatA.length, b: houseEatB.length });
  ok(houseEatA[0].holeId === houseEatB[0].holeId && houseEatA[0].points === houseEatB[0].points && houseEatA[0].basePoints === 260, 'both clients receive the same authoritative eater and points for the shared house', { a: houseEatA[0], b: houseEatB[0] });
  const postRaceA = await auth(A);
  const postRaceB = await auth(B);
  const pureSumBefore = preRace.holes.reduce((s, h) => s + h.buildingsEaten, 0);
  const oneDeltaA = postRaceA.holes.reduce((s, h) => s + h.buildingsEaten, 0) - pureSumBefore;
  const readHouseRender = (c) => c.page.evaluate(({ id }) => {
    const v = window.__game.online.getAuthoritativeView();
    const r = window.__game.renderer;
    const view = r.views.get(id);
    const rt = r.entityRuntime.get(id);
    return {
      active: v.entities[id]?.active ?? null,
      viewExists: Boolean(view),
      visible: Boolean(view && view.group.visible),
      sinking: Boolean(rt && rt.sink),
      simActive: Boolean(rt && rt.simActive),
    };
  }, { id: houseChoice.id });
  await waitUntil(async () => {
    const [sa, sb] = await Promise.all([readHouseRender(A), readHouseRender(B)]);
    return sa.active === false && sb.active === false && sa.visible === false && sb.visible === false && !sa.sinking && !sb.sinking;
  }, 'eaten house view sinks and becomes hidden on both clients', 5000, 60);
  const houseRender = await Promise.all([readHouseRender(A), readHouseRender(B)]);
  ok(houseRender.every((s) => s.viewExists && s.active === false && s.simActive === false && s.visible === false && s.sinking === false), 'after the sink both renderers keep exactly one hidden view for the eaten house (authoritatively inactive, not drawn)', houseRender);
  ok(houseEatA[0].holeId === (await info(A)).selfId || houseEatA[0].holeId === (await info(B)).selfId, 'the eaten house belongs to one of the two real players');
  ok(oneDeltaA >= 1 && postRaceA.holes.every((h) => postRaceB.holes.some((o) => o.id === h.id && o.score === h.score && o.buildingsEaten === h.buildingsEaten)), 'both clients converge to identical scores/building counts after the contention', { a: postRaceA.holes, b: postRaceB.holes });
  // Either racer may have been swallowed while cutting through houses during the contention; wait for normal
  // server respawn (and shield) before the drop / gold phase so later steps act on alive players.
  const deadAfterRace = new Set();
  for (const [c, id] of [[A, a0.selfId], [B, b0.selfId]]) {
    const h = postRaceA.holes.find((x) => x.id === id) || postRaceB.holes.find((x) => x.id === id);
    if (h && h.alive === false) deadAfterRace.add(c.name);
  }
  if (deadAfterRace.size) console.log(`  (post-contention death detected: ${[...deadAfterRace].join(',')}; waiting for normal respawn)`);
  const postRaceAliveList = await Promise.all([A, B].map((c) => waitUntil(async () => {
    const a = await auth(c);
    return a && a.self.alive ? a : null;
  }, `${c.name} alive again after contention`, 9000, 80)));
  const postRaceAlive = postRaceAliveList.map((x) => x); // [hostAuth, guestAuth]
  const revived = [];
  for (const [i, c] of [A, B].entries()) {
    const a = postRaceAlive[i];
    if (deadAfterRace.has(c.name)) revived.push({ who: c.name, alive: a.self.alive, shieldActive: a.self.shieldUntil > a.tick, shieldUntil: a.self.shieldUntil, tick: a.tick });
  }
  ok(postRaceAlive.every((a) => a.self.alive) && revived.every((r) => r.alive && r.shieldActive), 'both players are alive after contention; anyone swallowed respawned normally with a shield window', { alive: postRaceAlive.map((a) => ({ id: a.self.id, alive: a.self.alive, r: a.self.r, score: a.self.score })), revived });
  void postRaceB;

  // =========================================================================
  console.log('\n[E7] brief socket drop on host → automatic reconnect with old socket closed, new socket + full snapshot');
  const beforeDrop = await auth(A);
  await A.page.evaluate(() => {
    const inp = window.__game.input;
    if (inp.__e2eLog) return;
    inp.__e2eLog = [];
    const orig = inp.setEnabled.bind(inp);
    inp.setEnabled = (value) => {
      inp.__e2eLog.push({ enabled: value, t: performance.now() });
      return orig(value);
    };
  });
  const dropMeta = await A.page.evaluate(() => {
    const t = window.__game.online.transport;
    const oldId = t?.socket?.__e2eId ?? null;
    const gen = t?.generation ?? null;
    const stateCount = window.__e2eStateLog.length;
    const lifeCount = window.__e2eWsLife.length;
    if (t && t.socket) t.socket.close();
    return { oldId, gen, stateCount, lifeCount };
  });
  ok(dropMeta.oldId !== null, 'host had a live game WebSocket before the drop', dropMeta);
  const reconnected = await waitUntil(async () => {
    const i = await info(A);
    const a = await auth(A);
    if (i.connection === 'connected' && i.phase === 'playing' && i.inLiveUi && a && a.tick > beforeDrop.tick + 2) {
      return { i, a };
    }
    return null;
  }, 'host auto reconnects into the same live round', 12000, 40);
  const afterDrop = reconnected.a;
  ok(afterDrop.matchId === beforeDrop.matchId && afterDrop.selfId === beforeDrop.selfId && afterDrop.self.seat === beforeDrop.self.seat, 'reconnect keeps the same match, player id and seat (no new seat)', { before: beforeDrop.selfId, after: afterDrop.selfId });
  ok(afterDrop.tick > beforeDrop.tick + 2, 'server kept advancing while the socket was down; full snapshot catches up', { before: beforeDrop.tick, after: afterDrop.tick });
  ok(afterDrop.holes.length === 2 && afterDrop.self.alive === true && afterDrop.self.score >= beforeDrop.self.score, 'reconnect restores full authoritative state without replaying old rewards', { scoreBefore: beforeDrop.self.score, scoreAfter: afterDrop.self.score });
  const dropEvidence = await A.page.evaluate(() => ({
    life: window.__e2eWsLife,
    states: window.__e2eStateLog,
    ws: window.__e2eWs,
    gen: window.__game.online.transport.generation,
    sockId: window.__game.online.transport.socket?.__e2eId ?? null,
    overlay: (() => { const el = document.querySelector('.mp-reconnect'); const root = document.querySelector('.mp-lobby'); return { exists: Boolean(el), hidden: root ? root.classList.contains('is-hidden') : null, text: el ? el.innerText.replace(/\s+/g, ' ').slice(0, 80) : null }; })(),
  }));
  const oldClose = dropEvidence.life.find((e) => e.id === dropMeta.oldId && e.event === 'close');
  const newOpen = dropEvidence.life.find((e) => e.id !== dropMeta.oldId && e.id === dropEvidence.sockId && e.event === 'open');
  ok(Boolean(oldClose), 'the old game WebSocket really received a close event', { oldId: dropMeta.oldId, life: dropEvidence.life });
  ok(newOpen && dropEvidence.gen !== dropMeta.gen && dropEvidence.sockId !== dropMeta.oldId, 'a brand-new WebSocket replaced it in a newer transport generation', { before: { id: dropMeta.oldId, gen: dropMeta.gen }, after: { id: dropEvidence.sockId, gen: dropEvidence.gen }, newOpen });
  const freshStates = dropEvidence.states.slice(dropMeta.stateCount);
  const reconnectState = freshStates.find((s) => s.connection === 'reconnecting');
  ok(Boolean(reconnectState), 'session entered the reconnecting state after the socket closed (observed via public subscribe, not a swallowed poll)', freshStates);
  const fullOnNew = dropEvidence.ws.find((m) => m.type === 'full' && m.wsId === dropEvidence.sockId && m.matchId === beforeDrop.matchId && m.tick >= beforeDrop.tick);
  ok(Boolean(fullOnNew), 'the new socket received a full snapshot for the same match that catches up past the pre-drop tick', { full: dropEvidence.ws.filter((m) => m.type === 'full').slice(-3), sockId: dropEvidence.sockId, beforeTick: beforeDrop.tick });
  const overlayEvidence = await A.page.evaluate(() => window.__e2eOverlaySeen || []);
  ok(Boolean(reconnectState.overlay) || overlayEvidence.some((o) => o.visible && o.text.includes('重连')) || dropEvidence.overlay.exists, 'LobbyUI rendered its reconnect overlay while the connection was down', { reconnectState, overlayNow: dropEvidence.overlay, overlayEvidence });
  const dropHud = await hud(A);
  ok(dropHud.singleResultVisible === false && dropHud.hudHidden === false && dropHud.appClass.includes('is-online'), 'host stays in the online HUD after reconnect');
  await A.page.waitForTimeout(140);
  const reconnectInput = await A.page.evaluate(() => ({ enabled: window.__game.input.isEnabled(), log: window.__game.input.__e2eLog || [] }));
  const reconnectInputState = await inputState(A);
  ok(reconnectInput.log.some((e) => e.enabled === false) && reconnectInput.enabled === true && reconnectInput.log[reconnectInput.log.length - 1]?.enabled === true, 'reconnect disables InputController while the socket is down and re-enables it once the same round resumes', reconnectInput);
  ok(reconnectInputState.enabled === true && reconnectInputState.arrowConsumed === true && reconnectInputState.joystickHidden === true, 'after reconnect the input controller is live again (arrows consumed, idle joystick hidden)', reconnectInputState);

  // =========================================================================
  console.log('\n[E8] guest moves to a shared gold landing spot; gold preview (1700) → spawn (1800) → pickup');
  const bNow = (await auth(B)).self;
  const hostNow = (await auth(A)).self;
  const goldSpots = (await auth(B)).goldSpawns;
  // Pick the nearest gold spot to the guest, but stay away from the other player's hole (avoids a collision on the way/wait).
  let goldPick = goldSpots[0];
  let goldPickScore = Infinity;
  for (const g of goldSpots) {
    const dSelf = Math.hypot(g.x - bNow.x, g.z - bNow.z);
    const dHost = Math.hypot(g.x - hostNow.x, g.z - hostNow.z);
    const score = dSelf + Math.max(0, 26 - dHost) * 2.4;
    if (score < goldPickScore) { goldPickScore = score; goldPick = g; }
  }
  const goldTickStart = (await auth(A)).tick;
  console.log(`  (moving guest to gold spot at tick ${goldTickStart})`);
  const goldTrip = await B.page.evaluate(({ x, z }) => window.__e2eBot.moveTo(x, z, { stopDist: 0.55, timeout: 28000, settle: true }), { x: goldPick.x, z: goldPick.z });
  ok(goldTrip.ok, 'guest steers to a telegraphed gold landing spot before the drop window', { target: goldPick, trip: goldTrip, tick: (await auth(A)).tick });
  const bAtGold = (await auth(B)).self;
  ok(Math.hypot(bAtGold.x - goldPick.x, bAtGold.z - goldPick.z) < 1.2, 'guest waits on the gold landing spot', { dist: Math.hypot(bAtGold.x - goldPick.x, bAtGold.z - goldPick.z), target: goldPick });
  // Wait for BOTH clients to be inside frames 1700–1799 with HUD badge + renderer markers + server preview.
  // Crossing frame 1800 before observing the preview is an explicit failure (never silently skipped).
  let previewSnap = null;
  let lastSeen = null;
  const readPreviewState = async (c) => {
    const a = await auth(c);
    const h = await hud(c);
    const audit = await c.page.evaluate(() => window.__game.renderer.getDebugAudit());
    return { tick: a.tick, goldActive: a.goldActive, goldPreview: a.goldPreview, badges: h.badges, markers: audit.onlineGoldMarkers, goldEntities: a.entities.gold };
  };
  const previewReady = (s) => Array.isArray(s.goldPreview) && s.goldPreview.length === 3 &&
    s.badges.some((b) => b.includes('金箱预告')) && s.markers.visible && s.markers.count === 3 &&
    !s.goldActive && s.goldEntities.length === 3 && s.goldEntities.every((g) => !g.active);
  // Wait budget derived from the remaining frames to 1810 (50 ms/tick) plus 12 s slack, so a guest that
  // only reaches the spot just after frame 900 still gets the full wait to frame 1700.
  const budgetTick = Math.max((await auth(A)).tick, (await auth(B)).tick);
  const previewBudgetMs = Math.max(15000, Math.ceil((1810 - budgetTick) * 50 + 12000));
  console.log(`  (waiting up to ${(previewBudgetMs / 1000).toFixed(1)}s for preview window from tick ${budgetTick})`);
  const previewDeadline = Date.now() + previewBudgetMs;
  while (Date.now() < previewDeadline) {
    const [sa, sb] = await Promise.all([readPreviewState(A), readPreviewState(B)]);
    lastSeen = { aTick: sa.tick, bTick: sb.tick, aPreview: sa.goldPreview, bPreview: sb.goldPreview, aBadges: sa.badges, bBadges: sb.badges, aMarkers: sa.markers, bMarkers: sb.markers, aGold: sa.goldEntities };
    if (sa.tick >= 1800 || sb.tick >= 1800) {
      ok(false, 'gold preview window (frames 1700–1799) was observed on both clients before spawn 1800', lastSeen);
    }
    if (sa.tick >= 1700 && sb.tick >= 1700 && previewReady(sa) && previewReady(sb)) {
      previewSnap = { a: sa, b: sb };
      break;
    }
    await sleep(30);
  }
  ok(previewSnap !== null, 'gold preview state (server preview + HUD badge + renderer markers) observed on both clients within frames 1700–1799', lastSeen);
  ok(previewSnap.a.tick >= 1700 && previewSnap.a.tick < 1800 && previewSnap.b.tick >= 1700 && previewSnap.b.tick < 1800, 'both clients observed the telegraph window between frames 1700 and 1799 simultaneously', { a: previewSnap.a.tick, b: previewSnap.b.tick });
  ok(previewSnap.a.goldPreview.every((c) => goldSpots.some((g) => g.x === c.x && g.z === c.z)) && previewSnap.b.goldPreview.every((c) => goldSpots.some((g) => g.x === c.x && g.z === c.z)), 'frames 1700–1799 telegraph all three shared gold landing spots on both clients', { a: previewSnap.a.goldPreview, b: previewSnap.b.goldPreview });
  ok(previewSnap.a.badges.some((b) => b.includes('金箱预告')) && previewSnap.b.badges.some((b) => b.includes('金箱预告')), 'both HUDs show the gold-crate preview badge during frames 1700–1799', { a: previewSnap.a.badges, b: previewSnap.b.badges });
  ok(previewSnap.a.markers.visible && previewSnap.a.markers.count === 3 && previewSnap.b.markers.visible && previewSnap.b.markers.count === 3, 'both renderers show three telegraphed gold landing markers (separate from single-player cargo markers)', { a: previewSnap.a.markers, b: previewSnap.b.markers });
  const netPreview = await netEventsOf(A, a0.matchId);
  ok(netPreview.some((e) => e.type === 'goldPreview'), 'goldPreview authoritative net event is delivered to the main loop');
  await shot(A, '08-online-gold-preview-host.png');
  await shot(B, '09-online-gold-preview-mobile.png');
  await waitUntil(async () => {
    const a = await auth(A);
    const b = await auth(B);
    return a.tick >= 1800 && b.tick >= 1800;
  }, 'gold spawn frame 1800', 60000, 40);
  const pickEv = await waitUntil(async () => {
    const evsB = await eventsOf(B, a0.matchId);
    const e = evsB.find((x) => x.type === 'eat' && x.kind === 'gold');
    return e || null;
  }, 'guest standing on the gold spot swallows the gold crate', 4000, 60);
  const goldPopup = await waitUntil(async () => {
    const p = await B.page.evaluate(() => {
      const el = document.querySelector('.popup.score');
      if (!el) return null;
      return {
        text: el.innerText.replace(/\s+/g, ' '),
        main: el.querySelector('.popup-main')?.textContent ?? '',
        tag: el.querySelector('.popup-tag')?.textContent ?? '',
      };
    });
    return p && p.tag.includes('金箱') ? p : null;
  }, 'guest gold-crate score popup', 2500, 30);
  ok(goldPopup.main === '+520' && goldPopup.tag.includes('金箱') && !goldPopup.tag.includes('金潮'), 'online gold crate score popup keeps gold_online: shows the 金箱 tag and the unchanged +520 points', goldPopup);
  await A.page.waitForTimeout(260);
  const spawnA = await auth(A);
  const spawnB = await auth(B);
  const evsA = await eventsOf(A, a0.matchId);
  const evsB = await eventsOf(B, a0.matchId);
  const goldEatA = evsA.filter((e) => e.type === 'eat' && e.kind === 'gold' && e.entityId === pickEv.entityId);
  const goldEatB = evsB.filter((e) => e.type === 'eat' && e.kind === 'gold' && e.entityId === pickEv.entityId);
  ok(goldEatA.length === 1 && goldEatB.length === 1 && goldEatA[0].holeId === b0.selfId && pickEv.points === 520 && pickEv.basePoints === 520, 'first gold crate is credited once (+520 fixed) to the guest on both clients', { a: goldEatA, b: goldEatB });
  ok(spawnA.goldActive && spawnB.goldActive && spawnA.entities.gold.length === 3 && spawnA.entities.gold.filter((g) => g.active).length === 2 && spawnB.entities.gold.filter((g) => g.active).length === 2, 'remaining shared gold crates stay active/identical on both clients after one is taken', { a: spawnA.entities.gold, b: spawnB.entities.gold });
  ok(spawnB.self.goldCrates === (await auth(A)).holes.find((h) => h.id === b0.selfId).goldCrates && spawnB.self.goldCrates >= 1, 'gold crate count is tracked on the authoritative guest state');
  const spawnHudA = await hud(A);
  const spawnHudB = await hud(B);
  ok(spawnHudA.badges.some((b) => b.includes('金箱') && b.includes('2')) && spawnHudB.badges.some((b) => b.includes('金箱') && b.includes('2')), 'HUD gold badge shows remaining crates (2) on both clients', { a: spawnHudA.badges, b: spawnHudB.badges });
  const auditsAfter = await Promise.all([A, B].map((c) => c.page.evaluate(() => window.__game.renderer.getDebugAudit())));
  ok(auditsAfter.every((a) => !a.onlineGoldMarkers.visible), 'gold landing markers hide once crates have landed');
  const netSpawn = await netEventsOf(A, a0.matchId);
  ok(netSpawn.some((e) => e.type === 'goldSpawn'), 'goldSpawn authoritative net event is delivered to the main loop');
  await shot(A, '10-online-gold-spawn-host.png');
  await shot(B, '11-online-gold-spawn-mobile.png');

  // =========================================================================
  console.log('\n[E9] in-round local menu stops input but never pauses the server; wait for authoritative result');
  // Single-player pauseGame must be a guarded no-op while an online round is live.
  const singlePauseGuard = await A.page.evaluate(() => {
    const g = window.__game;
    g.pauseGame();
    return {
      appPhase: g.appPhase,
      singlePauseVisible: !document.getElementById('screen-pause').classList.contains('is-hidden'),
      onlinePauseVisible: !document.getElementById('screen-online-pause').classList.contains('is-hidden'),
      inputEnabled: g.input.isEnabled(),
    };
  });
  ok(singlePauseGuard.appPhase === 'playing' && !singlePauseGuard.singlePauseVisible && !singlePauseGuard.onlinePauseVisible && singlePauseGuard.inputEnabled, 'single-player pauseGame() cannot enter the offline pause path during an online round', singlePauseGuard);

  // Desktop mouse click on the HUD pause button → online menu only; server keeps running; resume restores input.
  const tickBeforeClickPause = (await auth(A)).tick;
  await A.page.click('#btn-pause');
  await waitUntil(async () => (await info(A)).pauseOpen === true, 'desktop #btn-pause opens online local menu', 3000, 40);
  const clickPauseHud = await hud(A);
  const clickPauseInput = await inputState(A);
  const clickPauseJoy = await probeCanvasJoystick(A, 'mouse');
  ok(clickPauseHud.onlinePauseVisible && !clickPauseHud.singlePauseVisible, 'desktop click on #btn-pause opens the online local menu (never the single-player pause overlay)');
  ok(clickPauseInput.enabled === false && clickPauseInput.arrowConsumed === false && !clickPauseJoy.joyAfterDown && !clickPauseJoy.joyAfterMove, 'online menu via #btn-pause disables InputController: arrows are not consumed and a canvas drag cannot show the joystick', { input: clickPauseInput, joy: clickPauseJoy });
  await A.page.waitForTimeout(650);
  const tickDuringClickPause = (await auth(A)).tick;
  const tickOtherDuringClickPause = (await auth(B)).tick;
  ok(tickDuringClickPause > tickBeforeClickPause + 5 && tickOtherDuringClickPause > tickBeforeClickPause, 'server keeps ticking while the desktop-clicked online menu is open', { before: tickBeforeClickPause, after: tickDuringClickPause, other: tickOtherDuringClickPause });
  await A.page.click('#btn-online-resume');
  await waitUntil(async () => (await info(A)).pauseOpen === false, 'desktop #btn-online-resume closes online local menu', 3000, 40);
  await A.page.waitForTimeout(140);
  const resumeInputA = await inputState(A);
  ok(resumeInputA.enabled === true && resumeInputA.arrowConsumed === true && resumeInputA.joystickHidden === true, 'desktop 继续对战 re-enables InputController for normal online gameplay', resumeInputA);
  const moveAfterClickResume = await moveOnlineTowardCenter(A, 'desktop resume');
  ok(moveAfterClickResume.ok, 'host can move again after resuming from the desktop-clicked online menu', moveAfterClickResume);

  // Mobile real touch tap on the same HUD button → online menu; server keeps running; touch tap resume restores input.
  const tickBeforeTapPause = (await auth(B)).tick;
  await B.page.tap('#btn-pause');
  await waitUntil(async () => (await info(B)).pauseOpen === true, 'mobile touch tap #btn-pause opens online local menu', 3000, 40);
  const tapPauseHud = await hud(B);
  const tapPauseInput = await inputState(B);
  const tapPauseJoy = await probeCanvasJoystick(B, 'touch');
  ok(tapPauseHud.onlinePauseVisible && !tapPauseHud.singlePauseVisible, 'mobile real touch tap on #btn-pause opens the online local menu (never the single-player pause overlay)');
  ok(tapPauseInput.enabled === false && tapPauseInput.arrowConsumed === false && !tapPauseJoy.joyAfterDown && !tapPauseJoy.joyAfterMove, 'mobile online menu disables InputController: arrows are not consumed and canvas touch drag shows no joystick', { input: tapPauseInput, joy: tapPauseJoy });
  await B.page.waitForTimeout(650);
  const tickDuringTapPause = (await auth(B)).tick;
  const tickOtherDuringTapPause = (await auth(A)).tick;
  ok(tickDuringTapPause > tickBeforeTapPause + 5 && tickOtherDuringTapPause > tickBeforeTapPause, 'server keeps ticking while the mobile touch-tapped online menu is open', { before: tickBeforeTapPause, after: tickDuringTapPause, other: tickOtherDuringTapPause });
  await B.page.tap('#btn-online-resume');
  await waitUntil(async () => (await info(B)).pauseOpen === false, 'mobile touch tap #btn-online-resume closes online local menu', 3000, 40);
  await B.page.waitForTimeout(140);
  const resumeInputB = await inputState(B);
  ok(resumeInputB.enabled === true && resumeInputB.arrowConsumed === true && resumeInputB.joystickHidden === true, 'mobile touch tap 继续对战 re-enables InputController for normal online gameplay', resumeInputB);
  const moveAfterTapResume = await moveOnlineTowardCenter(B, 'mobile touch resume');
  ok(moveAfterTapResume.ok, 'mobile guest can move again after touch-tapping 继续对战', moveAfterTapResume);

  // Keyboard Esc path stays on the exact same mode-dispatched menu.
  await A.page.keyboard.press('Escape');
  await waitUntil(async () => (await info(A)).pauseOpen === true, 'online local menu opens', 3000, 50);
  const pauseHud = await hud(A);
  ok(pauseHud.onlinePauseVisible && !pauseHud.singlePauseVisible, 'Escape opens the online local menu (never the single-player pause overlay)');
  const tickPausedA = (await auth(A)).tick;
  await A.page.waitForTimeout(700);
  const tickPausedB = (await auth(A)).tick;
  const tickOtherClient = (await auth(B)).tick;
  ok(tickPausedB > tickPausedA + 5 && tickOtherClient > tickPausedA, 'server keeps ticking while the local online menu is open (no global pause)', { before: tickPausedA, after: tickPausedB, other: tickOtherClient });
  await shot(A, '12-online-local-menu.png');
  await A.page.keyboard.press('Escape');
  await waitUntil(async () => (await info(A)).pauseOpen === false, 'online local menu closes', 3000, 50);
  await waitUntil(async () => {
    const [a, b] = await Promise.all([auth(A), auth(B)]);
    return a.phase === 'ended' && b.phase === 'ended' && a.tick >= 2399 && b.tick >= 2399 ? { a, b } : null;
  }, 'authoritative round end (tick 2399)', 45000, 150);
  await waitPhase(A, 'result', 6000);
  await waitPhase(B, 'result', 6000);
  await A.page.waitForTimeout(500);
  const [resA, resB, resHudA, resHudB] = await Promise.all([info(A), info(B), hud(A), hud(B)]);
  const rowsA = resA.result?.rows ?? [];
  const rowsB = resB.result?.rows ?? [];
  const publicRows = (rows) => rows.map(({ isSelf, ...rest }) => rest);
  ok(rowsA.length === 2 && rowsB.length === 2 && JSON.stringify(publicRows(rowsA)) === JSON.stringify(publicRows(rowsB)), 'both clients receive the identical final ranking rows (rank/id/name/score/buildings/opponents/champion/tie; only the perspective flag isSelf differs)', { a: rowsA, b: rowsB });
  const selfRowA = rowsA.find((r) => r.isSelf);
  const selfRowB = rowsB.find((r) => r.isSelf);
  ok(rowsA.filter((r) => r.isSelf).length === 1 && rowsB.filter((r) => r.isSelf).length === 1 && selfRowA?.id === a0.selfId && selfRowB?.id === b0.selfId && selfRowA?.name === '<b>星河</b>' && selfRowB?.name === '<i>月牙</i>' && selfRowA?.name !== selfRowB?.name, 'each client row marks its own player as isSelf by id and keeps its distinct tagged nickname', { aSelf: selfRowA, bSelf: selfRowB });
  ok(resA.result.roundId === resB.result.roundId && resA.result.roundId === a0.matchId && resA.result.championCount === resB.result.championCount, 'result belongs to the same match and agrees on champion count');
  ok(resHudA.resultVisible && resHudB.resultVisible && resHudA.resultRows.length === 2 && resHudB.resultRows.length === 2 && resHudA.resultTitle && resHudB.resultTitle, 'LobbyUI result panel renders on both desktop and mobile', { a: resHudA.resultTitle, b: resHudB.resultTitle });
  ok(resHudA.resultRows.filter((r) => r.self).length === 1 && resHudB.resultRows.filter((r) => r.self).length === 1 && resHudA.resultRows.find((r) => r.self).hole === a0.selfId && resHudB.resultRows.find((r) => r.self).hole === b0.selfId, 'each result panel highlights its own player row');
  ok(resHudA.resultRows.every((r) => rowsA.some((x) => x.id === r.hole && String(x.rank) === r.rank && x.isChampion === r.champion)) && resHudB.resultRows.every((r) => rowsB.some((x) => x.id === r.hole && String(x.rank) === r.rank && x.isChampion === r.champion)), 'DOM result rows match the authoritative ranking & champion flags', { aDom: resHudA.resultRows, aRows: rowsA, bDom: resHudB.resultRows, bRows: rowsB });
  ok(resHudA.resultRows.some((r) => r.text.includes('<b>星河</b>')) && resHudA.resultRows.some((r) => r.text.includes('<i>月牙</i>')) && resHudB.resultRows.some((r) => r.text.includes('<b>星河</b>')) && resHudB.resultRows.some((r) => r.text.includes('<i>月牙</i>')), 'both tagged nicknames stay literal plain text in both settlement result panels', { a: resHudA.resultRows, b: resHudB.resultRows });
  ok(resHudA.hudHidden && resHudB.hudHidden && !resHudA.singleResultVisible && !resHudB.singleResultVisible, 'online result hides the live HUD and never shows the single-player result panel');
  const resultInputA = await inputState(A);
  const resultInputB = await inputState(B);
  const resultJoyA = await probeCanvasJoystick(A, 'mouse');
  const resultJoyB = await probeCanvasJoystick(B, 'touch');
  ok(!resultInputA.enabled && !resultInputB.enabled && !resultInputA.arrowConsumed && !resultInputB.arrowConsumed && !resultJoyA.joyAfterDown && !resultJoyB.joyAfterDown, 'online result leaves InputController disabled: arrows are not consumed and no joystick can appear', { a: resultInputA, b: resultInputB, joyA: resultJoyA, joyB: resultJoyB });
  const recordsAfterRound = await A.page.evaluate(() => ({ raw: localStorage.getItem('blackhole_records_v2'), best: document.getElementById('hud-best')?.textContent ?? '' }));
  ok(recordsAfterRound.raw === null || recordsAfterRound.raw === frozen1.records, 'online round does not write single-player records / best scores', recordsAfterRound);
  await shot(A, '13-online-result-host.png');
  await shot(B, '14-online-result-mobile.png');

  // =========================================================================
  console.log('\n[E10] rematch in the same room → new matchId + new map seed; stale round data cleared');
  const oldMatchId = a0.matchId;
  const oldSeed = mapA.seed;
  await clickAction(A, 'rematch');
  await waitPhase(A, 'lobby', 5000);
  // One player's rematch transitions the whole room back to the lobby; the guest's result panel is replaced too.
  await waitPhase(B, 'lobby', 5000);
  await A.page.waitForTimeout(250);
  const rematchA = await A.page.evaluate(() => window.__game.online.getViewState());
  const rematchB = await B.page.evaluate(() => window.__game.online.getViewState());
  ok(rematchA.phase === 'lobby' && rematchB.phase === 'lobby' && rematchA.room?.code === roomCode && rematchB.room?.code === roomCode && rematchA.room?.roundNumber === 2, '再来一局 returns both clients to the same-room lobby (round 2, same code)', { a: rematchA.room?.roundNumber, b: rematchB.room?.roundNumber });
  ok(rematchA.room?.hostId === b0.selfId && rematchB.room?.hostId === b0.selfId && rematchA.room?.members.find((m) => m.isSelf)?.isHost === false && rematchB.room?.members.find((m) => m.isSelf)?.isHost === true, 'the guest remains the real room host after rematch (host was transferred when the host socket dropped)', { aHostId: rematchA.room?.hostId, bHostId: rematchB.room?.hostId, aSelfHost: rematchA.room?.members.find((m) => m.isSelf)?.isHost, bSelfHost: rematchB.room?.members.find((m) => m.isSelf)?.isHost });
  const afterRematchUi = await hud(A);
  ok(afterRematchUi.hudHidden && afterRematchUi.resultVisible === false && afterRematchUi.lobbyRootHidden === false, 'rematch lobby shows the room UI again and hides the result panel/HUD');
  await waitUntil(async () => {
    const rA = await A.page.evaluate(() => (window.__game.online.getViewState().room?.members.filter((m) => !m.isAi) ?? []).map((m) => m.ready));
    const rB = await B.page.evaluate(() => (window.__game.online.getViewState().room?.members.filter((m) => !m.isAi) ?? []).map((m) => m.ready));
    if (rA.length === 2 && rA.every(Boolean) && rB.every(Boolean)) return true;
    if (rA.length === 2 && rA.some((v) => !v)) await clickAction(A, 'ready', 1200).catch(() => {});
    if (rB.length === 2 && rB.some((v) => !v)) await clickAction(B, 'ready', 1200).catch(() => {});
    return false;
  }, 'both ready for rematch', 8000, 220);
  await A.page.waitForTimeout(180);
  const startButtons = await Promise.all([A, B].map((c) => c.page.locator('[data-action="start"]').count()));
  ok(startButtons[0] === 0 && startButtons[1] === 1, 'only the actual host (guest) sees the start button in the rematch lobby', { host: startButtons[0], guestHost: startButtons[1] });
  await Promise.all([A, B].map((c) => c.page.evaluate(() => {
    window.__e2eEvents = [];
    window.__e2eNetEvents = [];
    window.__e2eWs = [];
  })));
  await B.page.click('[data-action="start"]', { timeout: 5000 });
  await waitPhase(A, 'playing', 8000);
  await waitPhase(B, 'playing', 8000);
  await waitLive(A, 6000);
  await waitLive(B, 6000);
  // Capture the fresh-round state immediately (kickoff) before any frame delay can let a passive pickup score.
  const r2OpenA = await auth(A);
  const r2OpenB = await auth(B);
  const r2InfoA = await info(A);
  await installBot(A);
  await installBot(B);
  await A.page.waitForTimeout(350);
  const r2A = await auth(A);
  const r2B = await auth(B);
  const r2HudA = await hud(A);
  ok(r2A.matchId !== oldMatchId && r2A.matchId === r2B.matchId && r2A.roundId === undefined, 'second round has a new matchId shared by both clients', { old: oldMatchId, new: r2A.matchId });
  ok(r2InfoA.mapSeed !== oldSeed && r2InfoA.mapSeed === (await info(B)).mapSeed, 'rematch changes the map seed while both clients stay in sync', { old: oldSeed, new: r2InfoA.mapSeed });
  ok(r2OpenA.goldActive === false && r2OpenA.goldPreview === null && r2OpenB.goldActive === false && r2OpenA.tick < 60 && r2OpenA.self.score < 500 && r2OpenB.self.score < 500, 'new round live state is fresh (tick near zero, no gold preview/crates, no carried-over score; small early scores may come from passive pickups)', { aScore: r2OpenA.self.score, bScore: r2OpenB.self.score, tick: r2OpenA.tick });
  ok(r2HudA.bestLabel === '房间' && r2HudA.best === roomCode && r2HudA.hudHidden === false && !r2HudA.resultVisible, 'second round shows the live online HUD again');
  // Raw WS stream after clearing before kickoff: every delta/full/result must belong to the new round.
  const rawA = await A.page.evaluate(() => window.__e2eWs);
  const rawB = await B.page.evaluate(() => window.__e2eWs);
  ok(rawA.length > 0 && rawB.length > 0 && rawA.every((m) => m.matchId === r2A.matchId) && rawB.every((m) => m.matchId === r2A.matchId), 'raw WebSocket delta/full/result frames after rematch carry only the new matchId on both clients (no stale old-round frames)', { old: oldMatchId, new: r2A.matchId, aTypes: [...new Set(rawA.map((m) => m.type))], aMatches: [...new Set(rawA.map((m) => m.matchId))], bMatches: [...new Set(rawB.map((m) => m.matchId))] });
  const fullNewA = rawA.find((m) => m.type === 'full' && m.matchId === r2A.matchId);
  const fullNewB = rawB.find((m) => m.type === 'full' && m.matchId === r2A.matchId);
  ok(Boolean(fullNewA && fullNewB) && fullNewA.holes?.length === 2 && fullNewB.holes?.length === 2 && fullNewA.holes.every((h) => h.score === 0) && fullNewB.holes.every((h) => h.score === 0) && !fullNewA.goldActive && !fullNewB.goldActive && fullNewA.goldPreviewCount === 0 && fullNewB.goldPreviewCount === 0, 'authoritative full snapshot of the rematch starts both players at 0 score with no gold preview/crates', { a: fullNewA && { tick: fullNewA.tick, holes: fullNewA.holes, goldActive: fullNewA.goldActive, preview: fullNewA.goldPreviewCount }, b: fullNewB && { tick: fullNewB.tick, holes: fullNewB.holes, goldActive: fullNewB.goldActive, preview: fullNewB.goldPreviewCount } });
  const rawDeltasA = rawA.filter((m) => m.type === 'delta');
  const rawTicksA = rawDeltasA.map((m) => m.tick);
  ok(rawDeltasA.length >= 3 && Math.min(...rawTicksA) <= 2 && rawTicksA.every((t, i) => i === 0 || t > rawTicksA[i - 1]), 'raw delta stream for the second round starts near tick 0 and advances monotonically under the new matchId', { count: rawDeltasA.length, first: rawTicksA.slice(0, 6), last: rawTicksA[rawTicksA.length - 1] });
  // movement still works in the second round
  const moveStart2 = (await auth(A)).self;
  const moveRes2 = await A.page.evaluate(() => {
    const v = window.__game.online.getAuthoritativeView();
    const h = v.holes[v.you.playerId];
    return window.__e2eBot.moveTo(h.x + 2.5, h.z + 0.2, { stopDist: 0.7, timeout: 6000 });
  });
  ok(moveRes2.ok && Math.hypot(moveRes2.x - moveStart2.x, moveRes2.z - moveStart2.z) > 1.2, 'host can move again in the rematch round', { from: moveStart2, to: { x: moveRes2.x, z: moveRes2.z } });
  // Generate at least one real game event in round 2 and verify both the recorded frame events and raw wire frames keep the new matchId.
  const r2eat = await A.page.evaluate(() => window.__e2eBot.eatStatic({ minR: 1.02, timeout: 8000 }));
  ok(r2eat.ok, 'host eats a city item in the rematch round to produce a live event', r2eat);
  const r2EventsA = await waitUntil(async () => {
    const evs = await eventsOf(A, r2A.matchId);
    return evs.length > 0 ? evs : null;
  }, 'second-round events recorded from raw-WS-matched frames', 4000, 40);
  const recordedA = await A.page.evaluate(() => window.__e2eEvents);
  ok(recordedA.length > 0 && recordedA.every((e) => e.matchId === r2A.matchId && e.frameMatchId === r2A.matchId && e.tick >= 0), 'recorded second-round events carry only the new matchId (matched against raw WS, not overwritten from the frame)', { count: recordedA.length, sample: recordedA.slice(0, 3).map((e) => ({ type: e.type, matchId: e.matchId, frameMatchId: e.frameMatchId, tick: e.tick })) });
  const rawEventsA = (await A.page.evaluate(() => window.__e2eWs)).flatMap((m) => (m.events || []).map((e) => e.type));
  ok(r2EventsA.length > 0 && rawEventsA.length > 0, 'both recorded events and raw delta events exist for the second round', { recorded: r2EventsA.length, rawEvents: rawEventsA.length });

  // =========================================================================
  console.log('\n[E11] exit round → entry → main menu → single-player regression & no network');
  await A.page.click('#btn-pause');
  await waitUntil(async () => (await info(A)).pauseOpen === true, 'host opens online local menu', 2500, 40);
  const tickBeforeLeave = (await auth(A)).tick;
  await A.page.waitForTimeout(450);
  const tickAfterWait = (await auth(B)).tick;
  ok(tickAfterWait > tickBeforeLeave + 3, 'while host is in the local menu the round for the guest keeps running');
  await A.page.click('#btn-online-leave');
  await waitUntil(async () => {
    const i = await info(A);
    return i.phase === 'entry' && i.connection === 'idle' ? i : null;
  }, 'host leaves to entry', 5000, 60);
  await A.page.waitForTimeout(200);
  const entryA = await hud(A);
  ok(entryA.entryVisible && !entryA.lobbyRootHidden && !entryA.hudHidden === false, 'leaving the match returns the host to the lobby entry screen', entryA);
  const leaveInputA = await inputState(A);
  const leaveJoyA = await probeCanvasJoystick(A, 'mouse');
  ok(leaveInputA.enabled === false && leaveInputA.arrowConsumed === false && leaveInputA.joystickHidden && !leaveJoyA.joyAfterDown, 'leaving via desktop-clicked 退出对战 disables InputController: arrows are not consumed and no joystick appears', { input: leaveInputA, joy: leaveJoyA });
  ok((await info(B)).phase === 'playing' && (await auth(B)).tick > tickAfterWait, 'guest stays in the running match after host leaves (AI takeover / server keeps going)', { phase: (await info(B)).phase });
  // guest also opens the local menu with a real touch tap and leaves with a real touch tap
  await B.page.tap('#btn-pause');
  await waitUntil(async () => (await info(B)).pauseOpen === true, 'guest opens online local menu', 2500, 40);
  const guestMenuInput = await inputState(B);
  ok(guestMenuInput.enabled === false && guestMenuInput.arrowConsumed === false, 'mobile guest touch-tapped menu also disables InputController before leaving', guestMenuInput);
  await B.page.tap('#btn-online-leave');
  await waitUntil(async () => (await info(B)).phase === 'entry', 'guest leaves to entry', 5000, 60);
  await B.page.waitForTimeout(200);
  const entryB = await hud(B);
  ok(entryB.entryVisible && !entryB.lobbyRootHidden, 'guest leaving also returns to the lobby entry screen');
  const leaveInputB = await inputState(B);
  const leaveJoyB = await probeCanvasJoystick(B, 'touch');
  ok(leaveInputB.enabled === false && leaveInputB.arrowConsumed === false && leaveInputB.joystickHidden && !leaveJoyB.joyAfterDown, 'leaving via mobile touch-tapped 退出对战 disables InputController: arrows are not consumed and no joystick appears', { input: leaveInputB, joy: leaveJoyB });
  // guest returns to the main menu
  await clickAction(B, 'close');
  await waitUntil(async () => {
    const h = await hud(B);
    return h.lobbyRootHidden && !h.entryVisible && !h.menuHidden && h.hudHidden;
  }, 'guest back to single-player main menu', 4000, 60);
  ok(!(await info(B)).inLiveUi && (await info(B)).open === false, 'closing the lobby returns to the offline main menu');
  // host closes entry too
  await clickAction(A, 'close');
  await waitUntil(async () => (await hud(A)).lobbyRootHidden && !(await hud(A)).menuHidden, 'host back to single-player main menu', 4000, 60);
  await A.page.waitForTimeout(300);
  const connAfterExit = await recordBaseline();
  if (baselineConnections !== null) ok(connAfterExit === baselineConnections, 'all online sockets are closed after exiting (server connections back to baseline)', { baseline: baselineConnections, now: connAfterExit });

  // Single-player regression in the same context: real single-player start, input, pause, home, records untouched.
  const menuBeforeSp = await A.page.evaluate(() => ({ best: document.getElementById('menu-best')?.textContent, wins: document.getElementById('menu-wins')?.textContent, records: localStorage.getItem('blackhole_records_v2') }));
  await A.page.click('#btn-start');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'playing'), 'single-player start', 4000, 50);
  await A.page.waitForTimeout(320);
  const sp0 = await A.page.evaluate(() => ({ now: window.__game.sim.state.now, phase: window.__game.sim.state.phase, bestLabel: document.getElementById('hud-best-label')?.textContent, appClass: document.getElementById('app').className, hudOnlineDisplay: getComputedStyle(document.getElementById('hud-online')).display, onlineInfo: window.__game.debug.onlineInfo() }));
  ok(sp0.phase === 'playing' && sp0.now > 0.1 && sp0.bestLabel === '本地最佳' && !sp0.appClass.includes('is-online') && sp0.hudOnlineDisplay === 'none' && sp0.onlineInfo.inLiveUi === false, 'single-player starts normally after online: local sim runs, 本地最佳 label returns, online chip hidden', sp0);
  const posBefore = await A.page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
  await A.page.keyboard.down('KeyW');
  await A.page.waitForTimeout(420);
  await A.page.keyboard.up('KeyW');
  const posAfter = await A.page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
  ok(Math.hypot(posAfter.x - posBefore.x, posAfter.z - posBefore.z) > 1.2, 'single-player keyboard movement still works after an online session', { before: posBefore, after: posAfter });
  await A.page.click('#btn-pause');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'paused'), 'single-player pause', 3000, 40);
  const spPause = await hud(A);
  ok(spPause.singlePauseVisible && !spPause.onlinePauseVisible, 'single-player pause overlay is intact');
  await A.page.click('#btn-resume');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'playing'), 'single-player resume', 3000, 40);
  const spResumeInput = await inputState(A);
  ok(spResumeInput.enabled === true && spResumeInput.arrowConsumed === true, 'single-player resume re-enables InputController after pause', spResumeInput);
  const spPosBefore2 = await A.page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
  await A.page.keyboard.down('KeyD');
  await A.page.waitForTimeout(420);
  await A.page.keyboard.up('KeyD');
  const spPosAfter2 = await A.page.evaluate(() => { const p = window.__game.sim.state.holes.find((h) => h.isHuman); return { x: p.x, z: p.z }; });
  ok(Math.hypot(spPosAfter2.x - spPosBefore2.x, spPosAfter2.z - spPosBefore2.z) > 1.2, 'single-player keyboard movement works again after resume', { before: spPosBefore2, after: spPosAfter2 });
  await A.page.keyboard.press('Escape');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'paused'), 'single-player Escape pause', 3000, 40);
  await A.page.keyboard.press('Escape');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'playing'), 'single-player Escape resume', 3000, 40);
  ok((await A.page.evaluate(() => window.__game.appPhase)) === 'playing', 'single-player Escape/P pause-resume path still works');
  await A.page.click('#btn-pause');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'paused'), 'single-player pause again', 3000, 40);
  await A.page.click('#btn-pause-home');
  await waitUntil(() => A.page.evaluate(() => window.__game.appPhase === 'menu'), 'single-player home', 3000, 40);
  await A.page.waitForTimeout(200);
  const menuAfterSp = await A.page.evaluate(() => ({ best: document.getElementById('menu-best')?.textContent, wins: document.getElementById('menu-wins')?.textContent, records: localStorage.getItem('blackhole_records_v2') }));
  ok(menuAfterSp.records === menuBeforeSp.records && menuAfterSp.best === menuBeforeSp.best, 'single-player records/menu remain untouched by the online round', { before: menuBeforeSp, after: menuAfterSp });
  const connAfterSp = await recordBaseline();
  if (baselineConnections !== null) ok(connAfterSp === baselineConnections, 'single-player session opens no WebSocket after leaving online', { baseline: baselineConnections, now: connAfterSp });

  // =========================================================================
  console.log('\n[E12] no page errors across both browsers');
  ok(A.errors.length === 0, 'host browser has no console errors or page exceptions', A.errors.slice(0, 6));
  ok(B.errors.length === 0, 'guest browser has no console errors or page exceptions', B.errors.slice(0, 6));

  console.log(`\nONLINE E2E PASS — ${passed} checks`);
  await A.context.close();
  await B.context.close();
} catch (err) {
  console.error('\nONLINE E2E FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (!EXTERNAL) stopProcs();
}

// ---------------------------------------------------------------------------
// In-page pointer steering bot (self-contained; drives InputController via real canvas PointerEvents).
// ---------------------------------------------------------------------------
function installBotInPage(pointerType) {
  const g = window.__game;
  const canvas = document.getElementById('game');
  const AZ = 0.72;
  const RIGHT = { x: Math.cos(AZ), z: -Math.sin(AZ) };
  const UP = { x: -Math.sin(AZ), z: -Math.cos(AZ) };
  const pid = pointerType === 'touch' ? 27 : 17;
  const MAX_STICK_PX = pointerType === 'mouse' ? 56 : 52;
  const bot = { down: false, cx: 0, cy: 0 };
  const fire = (type, x, y, buttons) => canvas.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: pid, pointerType, button: 0, buttons, isPrimary: true,
  }));
  bot.press = () => {
    const r = canvas.getBoundingClientRect();
    bot.cx = r.left + r.width / 2;
    bot.cy = r.top + r.height * 0.55;
    fire('pointerdown', bot.cx, bot.cy, 1);
    bot.down = true;
  };
  bot.steerScreen = (sx, sy, mag = 1) => {
    if (mag <= 0) { fire('pointermove', bot.cx, bot.cy, 1); return; }
    const R = mag >= 1 ? 70 : MAX_STICK_PX * mag;
    fire('pointermove', bot.cx + sx * R, bot.cy - sy * R, 1);
  };
  bot.release = () => { if (!bot.down) return; fire('pointerup', bot.cx, bot.cy, 0); bot.down = false; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const view = () => g.online.getAuthoritativeView();
  const self = () => { const v = view(); return v ? v.holes[v.you.playerId] ?? null : null; };
  const worldToScreen = (dx, dz) => {
    const l = Math.hypot(dx, dz) || 1;
    const ux = dx / l, uz = dz / l;
    return [ux * RIGHT.x + uz * RIGHT.z, ux * UP.x + uz * UP.z];
  };
  const planPath = (sx, sz, tx, tz, radius) => {
    const v = view();
    if (!v) return null;
    const b = v.layout.bounds;
    const step = 0.8;
    const nx = Math.floor((b.maxX - b.minX) / step) + 1;
    const nz = Math.floor((b.maxZ - b.minZ) / step) + 1;
    const blockers = [];
    // Scene buildings/props never block hole movement; only route around live opponent holes.
    for (const o of Object.values(v.holes || {})) {
      if (!o || o.id === v.you.playerId || !o.alive) continue;
      blockers.push({ x: o.x, z: o.z, r: o.r + radius * 1.25 + 1.1 });
    }
    const blocked = new Uint8Array(nx * nz);
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const x = b.minX + i * step, z = b.minZ + j * step;
        if (x < b.minX + 1.0 || x > b.maxX - 1.0 || z < b.minZ + 1.0 || z > b.maxZ - 1.0) { blocked[j * nx + i] = 1; continue; }
        for (const o of blockers) {
          if (Math.hypot(x - o.x, z - o.z) < o.r) { blocked[j * nx + i] = 1; break; }
        }
      }
    }
    const nearestFree = (x, z) => {
      const ci = Math.max(0, Math.min(nx - 1, Math.round((x - b.minX) / step)));
      const cj = Math.max(0, Math.min(nz - 1, Math.round((z - b.minZ) / step)));
      if (!blocked[cj * nx + ci]) return [ci, cj];
      for (let rad = 1; rad < 16; rad++) {
        for (let dj = -rad; dj <= rad; dj++) {
          for (let di = -rad; di <= rad; di++) {
            if (Math.max(Math.abs(di), Math.abs(dj)) !== rad) continue;
            const i = ci + di, j = cj + dj;
            if (i < 0 || j < 0 || i >= nx || j >= nz) continue;
            if (!blocked[j * nx + i]) return [i, j];
          }
        }
      }
      return null;
    };
    const s = nearestFree(sx, sz), t = nearestFree(tx, tz);
    if (!s || !t) return null;
    const prev = new Int32Array(nx * nz).fill(-1);
    const q = new Int32Array(nx * nz);
    let qh = 0, qt = 0;
    const sIdx = s[1] * nx + s[0], tIdx = t[1] * nx + t[0];
    q[qt++] = sIdx; prev[sIdx] = sIdx;
    while (qh < qt) {
      const cur = q[qh++];
      if (cur === tIdx) break;
      const ci = cur % nx, cj = (cur / nx) | 0;
      const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [di, dj] of nb) {
        const ni = ci + di, nj = cj + dj;
        if (ni < 0 || nj < 0 || ni >= nx || nj >= nz) continue;
        const idx = nj * nx + ni;
        if (prev[idx] !== -1 || blocked[idx]) continue;
        prev[idx] = cur;
        q[qt++] = idx;
      }
    }
    if (prev[tIdx] === -1) return null;
    const cells = [];
    let cur = tIdx, guard = 0;
    while (cur !== sIdx && guard++ < 100000) { cells.push(cur); cur = prev[cur]; }
    cells.reverse();
    return cells.map((idx) => ({ x: b.minX + (idx % nx) * step, z: b.minZ + ((idx / nx) | 0) * step }));
  };
  bot.moveTo = async (tx, tz, opts = {}) => {
    const stopDist = opts.stopDist ?? 0.45;
    const timeout = opts.timeout ?? 12000;
    const settle = opts.settle === true;
    const arriveDist = Math.min(stopDist, opts.arriveDist ?? Math.max(0.22, stopDist * 0.65));
    const deadline = Date.now() + timeout;
    bot.press();
    let path = null, pathIdx = 0, planAt = 0, planR = -1, last = null, sideUntil = 0, sideSign = 1, sideVec = null;
    // Settle mode: brake before the target, wait for the authoritative snapshot to confirm the hole
    // has really stopped, then make gentle low-speed corrections until it rests inside arriveDist.
    // Control stays on the normal pointer -> InputController -> OnlineSession path; it never writes state.
    let phase = 'cruise';
    let settled = null;
    const DECEL = 50;
    const BRAKE_LATENCY_S = 0.20;
    const CREEP_LATENCY_S = 0.16;
    try {
      while (Date.now() < deadline) {
        const h = self();
        if (!h) break;
        if (!h.alive) return { ok: false, reason: 'dead', x: h.x, z: h.z, r: h.r };
        const ddx = tx - h.x, ddz = tz - h.z;
        const dist = Math.hypot(ddx, ddz);
        if (!settle && dist <= stopDist) return { ok: true, x: h.x, z: h.z, r: h.r };
        const now = Date.now();
        if (!path || now > planAt || Math.abs(h.r - planR) > 0.22) {
          path = planPath(h.x, h.z, tx, tz, h.r);
          pathIdx = 0;
          planAt = now + 1800;
          planR = h.r;
        }
        while (path && pathIdx < path.length && Math.hypot(path[pathIdx].x - h.x, path[pathIdx].z - h.z) < 0.9) pathIdx += 1;
        let dx, dz;
        if (path && pathIdx < path.length) { dx = path[pathIdx].x - h.x; dz = path[pathIdx].z - h.z; }
        else { dx = ddx; dz = ddz; }
        let routeDist = Math.hypot(dx, dz);
        if (settle && path && pathIdx < path.length) {
          let px = path[pathIdx].x, pz = path[pathIdx].z;
          for (let i = pathIdx + 1; i < path.length; i++) {
            routeDist += Math.hypot(path[i].x - px, path[i].z - pz);
            px = path[i].x; pz = path[i].z;
          }
          routeDist += Math.hypot(tx - px, tz - pz);
        }
        if (settle) {
          const vtick = view()?.tick ?? 0;
          const navLen = Math.hypot(dx, dz) || 1;
          const ux = dx / navLen, uz = dz / navLen;
          const speed = Math.hypot(h.vx, h.vz);
          const vForward = Math.max(0, h.vx * ux + h.vz * uz);
          if (phase === 'wait') {
            bot.steerScreen(0, 0, 0);
            if (speed <= 0.12) {
              if (!settled) settled = { tick: vtick, x: h.x, z: h.z, samples: 1 };
              else if (vtick > settled.tick) {
                const drift = Math.hypot(h.x - settled.x, h.z - settled.z);
                if (drift <= 0.03) settled.samples += 1;
                else settled.samples = 1;
                settled.tick = vtick; settled.x = h.x; settled.z = h.z;
              }
            } else settled = null;
            if (settled && settled.samples >= 3) {
              if (dist <= arriveDist) return { ok: true, x: h.x, z: h.z, r: h.r, dist, settled: true };
              phase = 'creep';
              settled = null;
            }
            await sleep(50);
            continue;
          }
          if (phase === 'cruise') {
            const stopEst = (vForward * vForward) / (2 * DECEL) + vForward * BRAKE_LATENCY_S;
            if (routeDist <= stopEst + 0.08 + arriveDist) {
              phase = 'wait';
              settled = null;
              bot.steerScreen(0, 0, 0);
              await sleep(50);
              continue;
            }
          } else if (phase === 'creep') {
            const vmax = 11.2 - 0.38 * Math.min(5.45, Math.max(1.05, h.r));
            const stopEst = (vForward * vForward) / (2 * DECEL) + vForward * CREEP_LATENCY_S;
            if (routeDist <= stopEst + 0.056) {
              phase = 'wait';
              settled = null;
              bot.steerScreen(0, 0, 0);
              await sleep(50);
              continue;
            }
            const creepSpeed = Math.min(2.4, Math.max(1.0, routeDist * 1.2));
            const mag = Math.min(1, Math.max(5.5 / MAX_STICK_PX, creepSpeed / vmax));
            const [sx, sy] = worldToScreen(dx, dz);
            bot.steerScreen(sx, sy, mag);
            await sleep(50);
            continue;
          }
        }
        if (now < sideUntil && sideVec) { dx = sideVec.x; dz = sideVec.z; }
        else if (last && now - last.t > 600) {
          const moved = Math.hypot(h.x - last.x, h.z - last.z);
          if (moved < 0.35) {
            sideSign = -sideSign;
            const l = Math.hypot(dx, dz) || 1;
            const ux = dx / l, uz = dz / l;
            const a = sideSign * 1.35, c = Math.cos(a), s = Math.sin(a);
            sideVec = { x: ux * c - uz * s, z: ux * s + uz * c };
            sideUntil = now + 420;
            path = null;
          }
          last = { x: h.x, z: h.z, t: now };
        } else if (!last) last = { x: h.x, z: h.z, t: now };
        const [sx, sy] = worldToScreen(dx, dz);
        bot.steerScreen(sx, sy);
        await sleep(50);
      }
      const h = self();
      return { ok: false, reason: 'timeout', x: h?.x, z: h?.z, r: h?.r, distance: h ? Math.hypot(tx - h.x, tz - h.z) : undefined, speed: h ? Math.hypot(h.vx, h.vz) : undefined, phase: settle ? phase : undefined };
    } finally {
      bot.release();
      await sleep(90);
    }
  };
  bot.eatStatic = async (opts = {}) => {
    const minR = opts.minR ?? 2.36;
    const timeout = opts.timeout ?? 45000;
    const deadline = Date.now() + timeout;
    const skipUntil = new Map();
    let eaten = 0;
    while (Date.now() < deadline) {
      const h = self(), v = view();
      if (!h || !v) { await sleep(100); continue; }
      if (!h.alive) { await sleep(120); continue; }
      if (h.r >= minR) return { ok: true, r: h.r, eaten };
      let best = null, bestD = Infinity;
      for (const def of v.layout.entities) {
        if (def.routeId) continue;
        if (def.kind !== 'prop' && def.kind !== 'tree' && def.kind !== 'car') continue;
        if (def.size > h.r * 1.0 + 1e-6) continue;
        if (def.kind === 'car' && !def.id.startsWith('parked_')) continue;
        if (def.kind === 'prop' && def.variant === 'cart') continue;
        const st = v.entities[def.id];
        if (!st || !st.active) continue;
        if (Date.now() < (skipUntil.get(def.id) ?? 0)) continue;
        const d = Math.hypot(st.x - h.x, st.z - h.z);
        if (d < bestD) { bestD = d; best = { id: def.id, x: st.x, z: st.z }; }
      }
      if (!best) { await sleep(140); continue; }
      const res = await bot.moveTo(best.x, best.z, { stopDist: 0.32, timeout: 5500 });
      if (!res.ok) skipUntil.set(best.id, Date.now() + 2500);
      await sleep(110);
      const st = view()?.entities[best.id];
      if (st && !st.active) eaten += 1;
      else skipUntil.set(best.id, Date.now() + 800);
    }
    const h = self();
    return { ok: !!h && h.r >= minR, r: h?.r ?? 0, eaten };
  };
  bot.moveToEntity = async (entityId, opts = {}) => {
    const deadline = Date.now() + (opts.timeout ?? 15000);
    while (Date.now() < deadline) {
      const v = view();
      const st = v?.entities[entityId];
      const h = self();
      if (!h) { await sleep(80); continue; }
      if (!st || !st.active) return { ok: true, gone: true, x: h.x, z: h.z, r: h.r };
      if (!h.alive) return { ok: false, reason: 'dead' };
      const res = await bot.moveTo(st.x, st.z, { stopDist: 0.35, timeout: 2600 });
      if (res.ok) return { ok: true, gone: false, x: res.x, z: res.z, r: res.r };
      await sleep(80);
    }
    return { ok: false, reason: 'timeout' };
  };
  window.__e2eBot = bot;
}
