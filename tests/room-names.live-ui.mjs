// Real two-browser invite-link duplicate-nickname retry regression:
// host creates a room → friend opens ?room=CODE, picks a color and tries a normalized duplicate
// nickname → concise NAME_TAKEN error keeps invite code / color / nickname input and never harms
// the host connection → friend renames and joins directly, retaining chosen color.
// Uses only random free ports (never 19246).
// Usage: node tests/room-names.live-ui.mjs
import assert from 'node:assert/strict';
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
  spawnProc(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: { ...process.env, PORT: String(SERVER_PORT), HOST: '127.0.0.1', HEARTBEAT_INTERVAL_MS: '0', BALANCE_RECORD_DIR: 'off' },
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

  async function openPage(context) {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`);
    });
    page.__errors = errors;
    await page.goto(`${LIVE}`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__live && window.__live.ready);
    return page;
  }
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
      busy: st.busy,
      error: st.error,
      profile: st.profile,
      code: st.room && st.room.code,
      members: st.room ? st.room.members.map((m) => ({ playerId: m.playerId, name: m.name, colorId: m.colorId, isHost: m.isHost, isSelf: m.isSelf })) : [],
    };
  });

  const ctxHost = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const ctxFriend = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageHost = await openPage(ctxHost);
  const pageFriend = await openPage(ctxFriend);

  console.log('\n[N1] host creates room with a display name');
  await pageHost.fill('[data-field="name"]', 'Alice');
  await pageHost.click('[data-action="create"]');
  await waitPhase(pageHost, 'lobby');
  const code = await pageHost.locator('[data-room-code]').innerText();
  ok(/^[A-Z0-9]{6}$/.test(code), 'host creates a real room', code);
  const hostBefore = await stateOf(pageHost);
  const hostSelf = hostBefore.members.find((m) => m.isSelf);
  ok(hostBefore.members.length === 1 && hostSelf.name === 'Alice' && hostSelf.isHost, 'host seat uses display name Alice', hostBefore.members);
  const hostId = hostSelf.playerId;

  console.log('\n[N2] friend opens invite link, picks color, duplicate normalized nickname is rejected without clearing form or host');
  await pageFriend.goto(`${LIVE}?room=${code}`, { waitUntil: 'networkidle' });
  await pageFriend.waitForFunction(() => window.__live && window.__live.ready);
  await pageFriend.click('[data-action="pick-color"][data-color="sky"]');
  await pageFriend.fill('[data-field="name"]', ' ａＬｉＣｅ ');
  await pageFriend.press('[data-field="name"]', 'Enter');
  await waitFor(async () => {
    const st = await stateOf(pageFriend);
    return st.phase === 'entry' && st.connection === 'idle' && st.busy === false && st.error === '昵称已被占用，请换一个';
  }, 'friend receives NAME_TAKEN error');

  const friendAfterError = await stateOf(pageFriend);
  const form = await pageFriend.evaluate(() => ({
    code: document.querySelector('[data-field="code"]')?.value ?? null,
    name: document.querySelector('[data-field="name"]')?.value ?? null,
    selectedColor: document.querySelector('.mp-color.is-selected')?.dataset.color ?? null,
    errorText: document.querySelector('[data-error]')?.textContent ?? null,
    inviteFlow: document.querySelector('.mp-entry')?.classList.contains('is-invite') ?? false,
    nameDisabled: document.querySelector('[data-field="name"]')?.disabled ?? true,
  }));
  ok(friendAfterError.phase === 'entry' && friendAfterError.connection === 'idle', 'rejected join returns entry to idle, ready to retry', friendAfterError);
  ok(form.code === code, 'invite room code is preserved in the input', form);
  ok(form.selectedColor === 'sky', 'chosen color is preserved after rejection', form);
  ok(form.name === 'ａＬｉＣｅ' && form.nameDisabled === false, 'nickname input keeps submitted display name and stays editable', form);
  ok(form.inviteFlow === true && form.errorText === '昵称已被占用，请换一个', 'concise error is shown in invite join form without dev text', form);

  const hostStill = await stateOf(pageHost);
  ok(hostStill.phase === 'lobby' && hostStill.connection === 'connected' && hostStill.members.length === 1, 'failed duplicate join does not clear or alter the host connection', hostStill);
  ok(hostStill.members[0].playerId === hostId && hostStill.members[0].name === 'Alice' && hostStill.members[0].isHost, 'host keeps its own id, name and host rights', hostStill.members);

  console.log('\n[N3] friend directly edits nickname and rejoins with preserved color/code');
  await pageFriend.fill('[data-field="name"]', 'Bob');
  await pageFriend.press('[data-field="name"]', 'Enter');
  await waitPhase(pageFriend, 'lobby');
  const friendJoined = await stateOf(pageFriend);
  const friendSelf = friendJoined.members.find((m) => m.isSelf);
  ok(friendJoined.members.length === 2, 'friend joins room after renaming', friendJoined.members);
  ok(friendSelf.name === 'Bob' && friendSelf.colorId === 'sky' && !friendSelf.isHost, 'renamed friend keeps chosen color and joins as member', friendSelf);
  ok(friendJoined.code === code, 'joined the same invite room', friendJoined.code);
  const hostFinal = await stateOf(pageHost);
  ok(hostFinal.members.length === 2 && hostFinal.members.some((m) => m.playerId === hostId && m.name === 'Alice' && m.isHost), 'host sees renamed friend and still holds host seat', hostFinal.members);
  ok(hostFinal.members.some((m) => m.name === 'Bob'), 'host sees unique renamed member', hostFinal.members);
  ok(pageHost.__errors.length === 0 && pageFriend.__errors.length === 0, 'no console/page errors', { host: pageHost.__errors, friend: pageFriend.__errors });

  console.log(`\nROOM NAMES LIVE UI PASS — ${passed} checks`);
  await ctxHost.close();
  await ctxFriend.close();
} catch (err) {
  console.error('\nROOM NAMES LIVE UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const p of procs) {
    try {
      p.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}
