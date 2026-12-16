// Real two-browser (Chromium) lobby persistence/background/refresh regression against
// server/src/index.ts + Vite /ws proxy on random free ports. Covers mobile host creating a room,
// background/network-off disconnect keeping host seat/host rights for a friend who opens the
// invite link, LobbyUI offline "等待重连" mapping, foreground auto reconnect, same-tab lobby
// refresh restore, normal start to playing, and a new invite link not hijacked by old tab credentials.
// Usage: node tests/online-client.lobby-reconnect.live-ui.mjs
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'index.ts');
if (!fs.existsSync(SERVER_ENTRY)) {
  console.log('SKIP: server/src/index.ts is not present in this checkout');
  process.exit(0);
}
if (!fs.existsSync(CHROME)) {
  console.log('SKIP: Chrome not available at CHROME_PATH');
  process.exit(0);
}

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 12000, intervalMs = 40) {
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
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const procs = [];
function spawnProc(cmd, args, opts) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  let log = '';
  p.stdout.on('data', (d) => (log += String(d)));
  p.stderr.on('data', (d) => (log += String(d)));
  p.getLog = () => log;
  procs.push(p);
  return p;
}

let browser = null;
try {
  const SERVER_PORT = await freePort();
  const VITE_PORT = await freePort();
  const BASE = `http://127.0.0.1:${VITE_PORT}`;
  const LIVE = `${BASE}/client/dev/liveHarness.html`;
  const HEALTH = `http://127.0.0.1:${SERVER_PORT}/healthz`;
  // Fast server heartbeat so a frozen/offline background host is detected and retained.
  spawnProc(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(SERVER_PORT), HOST: '127.0.0.1', HEARTBEAT_INTERVAL_MS: '700', BALANCE_RECORD_DIR: 'off' },
  });
  await waitFor(async () => (await fetch(HEALTH)).ok, 'server healthz', 20000, 100);
  spawnProc(path.join(ROOT, 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'], {
    cwd: ROOT,
    env: { ...process.env, BH_WS_TARGET: `ws://127.0.0.1:${SERVER_PORT}` },
  });
  await waitFor(async () => {
    try {
      return (await fetch(LIVE)).ok;
    } catch {
      return false;
    }
  }, 'vite dev server', 25000, 120);
  console.log(`real server :${SERVER_PORT} + vite proxy :${VITE_PORT} ready (random ports)`);

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio'],
  });

  async function newPage(context, viewport) {
    const page = await context.newPage();
    await page.setViewportSize(viewport);
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    page.__errors = errors;
    return page;
  }
  async function openLive(page, query = '') {
    await page.goto(`${LIVE}${query}`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__live && window.__live.ready);
  }
  const health = async () => (await fetch(HEALTH)).json();
  async function waitPhase(page, phase, timeout = 12000) {
    await page.waitForFunction((p) => window.__live.session.getViewState().phase === p, phase, { timeout });
    await page.waitForTimeout(60);
  }
  const stateOf = (page) => page.evaluate(() => {
    const s = window.__live.session;
    const st = s.getViewState();
    return {
      phase: st.phase,
      connection: st.connection,
      error: st.error,
      room: st.room && {
        code: st.room.code,
        hostId: st.room.hostId,
        members: st.room.members.map((m) => ({
          playerId: m.playerId, name: m.name, colorId: m.colorId, isHost: m.isHost, isSelf: m.isSelf, online: m.online, ready: m.ready,
        })),
      },
      cred: s.getCredential(),
      frame: window.__live.lastFrame(),
    };
  });

  const ctxHost = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await ctxHost.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const pageHost = await newPage(ctxHost, { width: 390, height: 844 });
  const ctxFriend = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  const pageFriend = await newPage(ctxFriend, { width: 390, height: 844 });

  // =======================================================================
  console.log('\n[B1] mobile host creates room; credential is private; invite link contains code only');
  await openLive(pageHost);
  await pageHost.fill('[data-field="name"]', '手机房主');
  await pageHost.click('[data-action="create"]');
  await waitPhase(pageHost, 'lobby');
  const code = await pageHost.locator('[data-room-code]').innerText();
  ok(/^[A-Z0-9]{6}$/.test(code), 'host created a real room in mobile viewport', code);
  const hostStart = await stateOf(pageHost);
  const hostSelf = hostStart.room.members.find((m) => m.isSelf);
  const hostId = hostSelf.playerId;
  const hostToken = hostStart.cred.reconnectToken;
  const hostColor = hostSelf.colorId;
  ok(hostStart.cred && hostStart.cred.lobby === true && hostStart.cred.matchId === '' && hostStart.cred.lobbyGraceMs === 180000, 'host stores a 3 minute lobby credential in sessionStorage', hostStart.cred);
  const rawStorage = await pageHost.evaluate(() => sessionStorage.getItem('bh.online.reconnect.v1'));
  ok(rawStorage && rawStorage.includes(hostToken) && !pageHost.url().includes(hostToken), 'credential only lives in sessionStorage, never in page URL');
  await pageHost.click('[data-action="copy-link"]');
  const copiedLink = await pageHost.evaluate(() => navigator.clipboard.readText());
  ok(copiedLink === `${BASE}/client/dev/liveHarness.html?room=${code}` && !copiedLink.includes(hostToken) && !copiedLink.includes('token'), 'copied invitation link carries only ?room=CODE and no credential', copiedLink);

  // =======================================================================
  console.log('\n[B2] host backgrounds / goes offline; friend joins original invite link and sees offline host waiting');
  const cdpHost = await ctxHost.newCDPSession(pageHost);
  await cdpHost.send('Page.enable');
  await cdpHost.send('Network.enable');
  await ctxHost.setOffline(true);
  // Mobile background/OS network cut: tab hidden, offline, and the live socket is closed by the OS.
  const cutHostSocket = await pageHost.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    const tr = window.__live.session.transport;
    const sock = tr && tr.socket;
    if (!sock) return false;
    sock.close();
    return true;
  });
  ok(cutHostSocket, 'precondition: host had a live socket to cut when backgrounding');
  await waitFor(async () => {
    const st = await stateOf(pageHost);
    return st.phase === 'lobby' && st.connection === 'reconnecting';
  }, 'host enters reconnect while offline', 5000);
  try {
    await cdpHost.send('Page.setWebLifecycleState', { state: 'frozen' });
  } catch {
    /* lifecycle freeze is best-effort; offline + hidden still simulates mobile background */
  }

  await openLive(pageFriend, `?room=${code}`);
  const inviteBefore = await pageFriend.evaluate(() => ({
    title: document.querySelector('.mp-title')?.textContent,
    code: document.querySelector('[data-field="code]')?.value,
    inputCode: document.querySelector('[data-field="code"]')?.value,
    color: document.querySelector('.mp-color.is-selected')?.dataset.color,
  }));
  ok(inviteBefore.inputCode === code && inviteBefore.color === 'pink', 'friend invite link opens join form prefilled with room code only', inviteBefore);
  await pageFriend.fill('[data-field="name"]', '朋友');
  await pageFriend.press('[data-field="name"]', 'Enter');
  await waitPhase(pageFriend, 'lobby');
  const friendJoined = await stateOf(pageFriend);
  const friendSelf = friendJoined.room.members.find((m) => m.isSelf);
  const offlineHost = friendJoined.room.members.find((m) => m.playerId === hostId);
  ok(friendJoined.room.members.length === 2 && offlineHost && offlineHost.isHost === true && offlineHost.online === false && offlineHost.name === '手机房主' && offlineHost.colorId === hostColor, 'friend joins while host offline: offline host keeps name, colour and host badge', offlineHost);
  ok(friendSelf && friendSelf.isHost === false && friendSelf.online === true, 'friend is a normal member waiting for host');
  await waitFor(async () => (await stateOf(pageFriend)).room.members.some((m) => m.playerId === hostId && m.online === false), 'friend sees host offline', 10000);
  const offlineUi = await pageFriend.evaluate(() => ({
    hostRow: document.querySelector(`.mp-member.is-offline`)?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    hostOfflineCount: document.querySelectorAll('.mp-member.is-offline').length,
    footer: document.querySelector('.mp-room-foot')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    startDisabled: document.querySelector('[data-action="start"]')?.disabled ?? null,
  }));
  ok(offlineUi.hostOfflineCount === 1 && offlineUi.hostRow.includes('手机房主') && offlineUi.hostRow.includes('房主') && offlineUi.hostRow.includes('等待重连'), 'LobbyUI maps offline host to existing 掉线/等待重连 state', offlineUi);
  ok(offlineUi.footer.includes('房主掉线') && offlineUi.footer.includes('等待重连') && offlineUi.startDisabled === null, 'friend lobby waits for host instead of offering start', offlineUi);

  // =======================================================================
  console.log('\n[B3] host returns to foreground / network → auto reconnect same identity and host rights');
  await ctxHost.setOffline(false);
  try {
    await cdpHost.send('Page.setWebLifecycleState', { state: 'active' });
  } catch {
    /* ignore */
  }
  await pageHost.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await waitFor(async () => {
    const st = await stateOf(pageHost);
    return st.phase === 'lobby' && st.connection === 'connected' && st.room && st.room.members.length === 2;
  }, 'host foreground auto reconnect', 15000);
  const hostBack = await stateOf(pageHost);
  const hostBackSelf = hostBack.room.members.find((m) => m.isSelf);
  ok(hostBackSelf && hostBackSelf.playerId === hostId && hostBackSelf.name === '手机房主' && hostBackSelf.colorId === hostColor && hostBackSelf.isHost === true, 'host foreground reconnect restores same playerId/name/colour/host');
  ok(hostBack.room.members.filter((m) => m.playerId === hostId).length === 1 && hostBack.room.members.some((m) => m.playerId === friendSelf.playerId && m.name === '朋友'), 'host reconnect has no duplicate seat and keeps friend list');
  ok(hostBack.cred && hostBack.cred.playerId === hostId && hostBack.cred.reconnectToken === hostToken && hostBack.cred.lobby === true, 'host kept original lobby credential');
  await waitFor(async () => {
    const st = await stateOf(pageFriend);
    return st.room && st.room.members.every((m) => m.online) && st.room.members.length === 2;
  }, 'friend sees host online again', 10000);
  const hostUiBack = await pageHost.evaluate(() => ({
    hostTag: document.querySelector('.mp-tag-host')?.textContent?.trim() ?? '',
    offlineRows: document.querySelectorAll('.mp-member.is-offline').length,
    startDisabled: document.querySelector('[data-action="start"]')?.disabled ?? null,
  }));
  ok(hostUiBack.hostTag.includes('房主') && hostUiBack.offlineRows === 0, 'host lobby UI shows host badge again and no offline row', hostUiBack);

  // =======================================================================
  console.log('\n[B4] same-tab refresh in lobby → auto restore same seat without re-entry');
  const beforeReload = await stateOf(pageHost);
  await pageHost.reload({ waitUntil: 'domcontentloaded' });
  await pageHost.waitForFunction(() => window.__live && window.__live.ready);
  await waitFor(async () => {
    const st = await stateOf(pageHost);
    return st.phase === 'lobby' && st.connection === 'connected' && st.room && st.room.members.length === 2;
  }, 'host lobby refresh restore', 12000);
  const afterReload = await stateOf(pageHost);
  const reloadSelf = afterReload.room.members.find((m) => m.isSelf);
  ok(reloadSelf && reloadSelf.playerId === hostId && reloadSelf.name === '手机房主' && reloadSelf.colorId === hostColor && reloadSelf.isHost === true, 'refreshing host tab restores same identity and host rights');
  ok(afterReload.room.members.length === 2 && afterReload.cred.reconnectToken === beforeReload.cred.reconnectToken, 'refresh keeps exactly two seats and reuses credential');
  const reloadUi = await pageHost.evaluate(() => ({
    entry: Boolean(document.querySelector('.mp-entry')),
    roomVisible: Boolean(document.querySelector('.mp-room')),
    code: document.querySelector('[data-room-code]')?.textContent?.trim(),
  }));
  ok(!reloadUi.entry && reloadUi.roomVisible && reloadUi.code === code, 'refresh returns straight to the room panel without entry form', reloadUi);

  // =======================================================================
  console.log('\n[B5] reconnected host starts normally → countdown → playing');
  await pageHost.click('[data-action="ready"]');
  await pageFriend.click('[data-action="ready"]');
  await waitFor(async () => {
    const [a, b] = await Promise.all([stateOf(pageHost), stateOf(pageFriend)]);
    return a.room && b.room && a.room.members.length === 2 && a.room.members.every((m) => m.ready) && b.room.members.every((m) => m.ready);
  }, 'both ready after reconnect/refresh', 10000);
  await waitFor(() => pageHost.evaluate(() => document.querySelector('[data-action="start"]')?.disabled === false), 'host start enabled again');
  await pageHost.click('[data-action="start"]');
  await waitPhase(pageHost, 'countdown');
  await waitPhase(pageFriend, 'countdown');
  await waitPhase(pageHost, 'playing', 10000);
  await waitPhase(pageFriend, 'playing', 10000);
  const play = await Promise.all([stateOf(pageHost), stateOf(pageFriend)]);
  ok(play[0].frame && play[1].frame && play[0].frame.roundId === play[1].frame.roundId && play[0].frame.seats === 2, 'reconnected host started a real 2-seat round for both browsers', { a: play[0].frame?.roundId, b: play[1].frame?.roundId });

  // =======================================================================
  console.log('\n[B6] new invite link in same tab is not hijacked by old room credential');
  const ctxOther = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  const pageOther = await newPage(ctxOther, { width: 390, height: 844 });
  await openLive(pageOther);
  await pageOther.fill('[data-field="name"]', '另一房主');
  await pageOther.click('[data-action="create"]');
  await waitPhase(pageOther, 'lobby');
  const otherCode = await pageOther.locator('[data-room-code]').innerText();
  ok(otherCode !== code, 'another room has a different code');
  // Friend tab still holds room-A round/lobby credential in sessionStorage; open new invite in same tab.
  await pageFriend.goto(`${LIVE}?room=${otherCode}`, { waitUntil: 'networkidle' });
  await pageFriend.waitForFunction(() => window.__live && window.__live.ready);
  await pageFriend.waitForTimeout(150);
  const hijack = await pageFriend.evaluate(() => ({
    phase: window.__live.session.getViewState().phase,
    room: window.__live.session.getViewState().room,
    credential: sessionStorage.getItem('bh.online.reconnect.v1'),
    code: document.querySelector('[data-field="code"]')?.value,
    entry: Boolean(document.querySelector('.mp-entry')),
  }));
  ok(hijack.phase === 'entry' && !hijack.room && hijack.entry && hijack.code === otherCode && hijack.credential === null, 'new invite link shows the new room join form and clears the old room credential instead of hijacking', hijack);

  const expectedOffline = (e) => e.includes('ERR_INTERNET_DISCONNECTED') || e.includes('WebSocket connection to');
  const unexpectedErrors = [...pageHost.__errors, ...pageFriend.__errors].filter((e) => !expectedOffline(e));
  ok(unexpectedErrors.length === 0 && ![...pageHost.__errors, ...pageFriend.__errors].some((e) => e.startsWith('pageerror:')), 'no unexpected page/console errors across reconnect, refresh, play and invite switch', unexpectedErrors);
  await ctxOther.close();
  await ctxFriend.close();
  await ctxHost.close();
  console.log(`\nLOBBY RECONNECT LIVE BROWSER PASS — ${passed} checks`);
} catch (err) {
  console.error('\nLOBBY RECONNECT LIVE BROWSER FAIL');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    /* ignore */
  }
  for (const p of procs) {
    if (p.exitCode === null) p.kill('SIGTERM');
  }
  await sleep(250);
  for (const p of procs) if (p.exitCode === null) p.kill('SIGKILL');
}
