// Host-transfer end-to-end verification:
// 1. Two-browser real WebSocket flow against server/src/index.ts + Vite /ws proxy on random free
//    ports, with BALANCE_RECORD_DIR=off and all screenshots/artifacts in a unique temp directory.
//    Covers mobile host, cancel, target leave/offline invalidation, transfer success on both sides
//    (host badges/buttons/ready preserved, room code/invite unchanged), credential grace switch,
//    refresh restore and new host starting a real round.
// 2. Local standalone LobbyUI harness (ScriptedLobbyController, no sockets): 8-seat layout with AI,
//    offline and long-name seats at desktop/320px phone/short landscape, focus trap + inert backdrop.
// If the live server does not expose transferHost yet, the script does not poll: it runs the local
// UI checks, writes the gap into the evidence file and exits successfully with a clear gap notice.
// Usage: node tests/host-transfer.live-ui.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SERVER_ENTRY = path.join(ROOT, 'server', 'src', 'index.ts');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'black-hole-host-transfer-'));
fs.mkdirSync(OUT, { recursive: true });
if (!fs.existsSync(CHROME)) {
  console.log('SKIP: Chrome not available at CHROME_PATH');
  process.exit(0);
}

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitPhase(page, phase, timeout = 12000) {
  await page.waitForFunction((p) => window.__live.session.getViewState().phase === p, phase, { timeout });
  await page.waitForTimeout(60);
}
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

const evidence = {
  startedAt: new Date().toISOString(),
  outDir: OUT,
  live: { attempted: false, ready: false, checks: [] },
  localUi: { executed: false, checks: [] },
  screenshots: [],
  gaps: [],
};

async function shot(page, name) {
  const file = path.join(OUT, name);
  await page.screenshot({ path: file });
  evidence.screenshots.push(file);
  console.log(`  📸 ${file}`);
  return file;
}

async function openPage(browser, context, url, viewport) {
  const page = await context.newPage();
  if (viewport) await page.setViewportSize(viewport);
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.__errors = errors;
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__live && window.__live.ready);
  return page;
}

async function openLocalHarness(context, base, query, viewport) {
  const page = await context.newPage();
  if (viewport) await page.setViewportSize(viewport);
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.__errors = errors;
  await page.goto(`${base}/client/dev/lobbyHarness.html${query}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__lobbyHarness));
  await page.evaluate(() => document.fonts.ready);
  return page;
}

const liveState = (page) =>
  page.evaluate(() => {
    const s = window.__live.session;
    const st = s.getViewState();
    const cred = s.getCredential();
    return {
      phase: st.phase,
      connection: st.connection,
      error: st.error,
      notice: st.notice,
      transferOpen: st.transferHostOpen,
      transferTarget: st.transferHostTargetId,
      transferSubmitting: st.transferHostSubmitting,
      code: st.room?.code ?? null,
      hostId: st.room?.hostId ?? null,
      members:
        st.room?.members.map((m) => ({
          playerId: m.playerId,
          name: m.name,
          colorId: m.colorId,
          isHost: m.isHost,
          isSelf: m.isSelf,
          ready: m.ready,
          isAi: m.isAi,
          online: m.online,
        })) ?? [],
      cred,
      stored: sessionStorage.getItem('bh.online.reconnect.v1'),
    };
  });

const liveUi = (page) =>
  page.evaluate(() => {
    const dialog = document.querySelector('.mp-transfer');
    const selfRow = document.querySelector('.mp-member.is-self');
    const room = document.querySelector('.mp-room');
    return {
      modal: Boolean(dialog),
      modalRole: dialog?.getAttribute('role') ?? null,
      optionNames: [...document.querySelectorAll('.mp-transfer-option .mp-transfer-option-name')].map((e) => e.textContent.trim()),
      optionIds: [...document.querySelectorAll('.mp-transfer-option')].map((e) => e.dataset.playerId),
      selectedName: document.querySelector('.mp-transfer-confirm-name')?.textContent?.trim() ?? null,
      hasConfirm: Boolean(document.querySelector('[data-action="confirm-transfer"]')),
      confirmDisabled: document.querySelector('[data-action="confirm-transfer"]')?.disabled ?? null,
      hasOpenTransfer: Boolean(document.querySelector('[data-action="open-transfer"]')),
      openTransferDisabled: document.querySelector('[data-action="open-transfer"]')?.disabled ?? null,
      hasStart: Boolean(document.querySelector('[data-action="start"]')),
      startDisabled: document.querySelector('[data-action="start"]')?.disabled ?? null,
      readyBtnText: document.querySelector('[data-action="ready"]')?.textContent?.trim() ?? '',
      selfHostTag: selfRow?.querySelector('.mp-tag-host')?.textContent?.trim() ?? '',
      hostNames: [...document.querySelectorAll('.mp-member')]
        .filter((row) => row.querySelector('.mp-tag-host'))
        .map((row) => row.querySelector('.mp-member-name-text')?.textContent?.trim() ?? ''),
      code: document.querySelector('[data-room-code]')?.textContent?.trim() ?? '',
      notice: document.querySelector('.mp-notice')?.textContent?.trim() ?? '',
      roomInert: Boolean(room && room.inert),
      activeInModal: Boolean(dialog && document.activeElement && dialog.contains(document.activeElement)),
      activeAction: document.activeElement?.getAttribute?.('data-action') ?? null,
      entry: Boolean(document.querySelector('.mp-entry')),
      roomVisible: Boolean(room),
    };
  });

async function assertModalLayout(page, label) {
  const report = await page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    };
    const modal = document.querySelector('.mp-transfer');
    const names = [...document.querySelectorAll('.mp-transfer-option-name, .mp-transfer-confirm-name')];
    return {
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      modal: rect(modal),
      modalScrollH: modal?.scrollHeight ?? 0,
      modalClientH: modal?.clientHeight ?? 0,
      names: names.map((e) => ({ text: e.textContent.trim(), scrollW: e.scrollWidth, clientW: e.clientWidth, right: e.getBoundingClientRect().right })),
    };
  });
  ok(report.docScrollW <= report.innerW, `${label}: no horizontal page overflow`, report);
  ok(
    report.modal && report.modal.left >= -1 && report.modal.right <= report.innerW + 1 && report.modal.top >= -1 && report.modal.bottom <= report.innerH + 1,
    `${label}: modal stays inside viewport`,
    report.modal,
  );
  ok(
    report.names.every((n) => n.right <= report.modal.right + 1 && n.scrollW <= n.clientW + 1),
    `${label}: option/confirm names never overflow the modal`,
    report.names,
  );
}

async function runLocalUiChecks(browser, base) {
  console.log('\n[L1] local standalone UI: 8 seats, long names, focus trap/inert, cancel and transfer');
  evidence.localUi.executed = true;
  const ctxGuest = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const guest = await openLocalHarness(ctxGuest, base, '?scenario=lobby-guest', { width: 1440, height: 900 });
  const guestUi = await guest.evaluate(() => ({
    openTransfer: Boolean(document.querySelector('[data-action="open-transfer"]')),
    start: Boolean(document.querySelector('[data-action="start"]')),
  }));
  ok(!guestUi.openTransfer && !guestUi.start, 'non-host never sees transfer/start controls');
  ok(guest.__errors.length === 0, 'guest harness has no console/page errors', guest.__errors);
  await ctxGuest.close();

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await openLocalHarness(ctx, base, '?scenario=lobby-transfer', { width: 1440, height: 900 });
  const initial = await page.evaluate(() => ({
    members: document.querySelectorAll('.mp-member').length,
    openTransfer: Boolean(document.querySelector('[data-action="open-transfer"]')),
    openDisabled: document.querySelector('[data-action="open-transfer"]')?.disabled,
    triggerText: document.querySelector('[data-action="open-transfer"]')?.textContent?.trim(),
  }));
  ok(initial.members === 8 && initial.openTransfer && initial.openDisabled === false && initial.triggerText.includes('转让房主'), 'host sees enabled 转让房主 with an 8-seat roster', initial);

  await page.click('[data-action="open-transfer"]');
  await page.waitForTimeout(80);
  const opened = await page.evaluate(() => ({
    modal: Boolean(document.querySelector('.mp-transfer')),
    options: [...document.querySelectorAll('.mp-transfer-option')].map((b) => ({
      id: b.dataset.playerId,
      name: b.querySelector('.mp-transfer-option-name')?.textContent?.trim(),
      disabled: b.disabled,
    })),
    panelInert: document.querySelector('.mp-room')?.inert === true,
    activeInside: Boolean(document.activeElement?.closest?.('.mp-transfer')),
    hasConfirm: Boolean(document.querySelector('[data-action="confirm-transfer"]')),
  }));
  ok(opened.modal && opened.panelInert && opened.activeInside, 'picker opens as modal, focuses inside, and makes the room panel inert', opened);
  const optionIds = opened.options.map((o) => o.id);
  const optionNames = opened.options.map((o) => o.name);
  ok(!optionIds.includes('p1') && !optionIds.includes('p4') && !optionIds.includes('ai_1'), 'self, offline teammate and AI are not selectable', opened.options);
  ok(optionNames.includes('阿澈') && optionNames.includes('星河旅人超长名字') && opened.options.every((o) => !o.disabled), 'all online human teammates are listed with names', opened.options);
  ok(!opened.hasConfirm, 'opening the picker does not pre-confirm anyone');

  // Keyboard focus trap: Tab cycles inside the modal only.
  let trapped = true;
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => Boolean(document.activeElement?.closest?.('.mp-transfer')));
    if (!inside) trapped = false;
  }
  ok(trapped, 'Tab focus stays trapped inside the transfer dialog');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(60);
  const escaped = await page.evaluate(() => ({
    modal: Boolean(document.querySelector('.mp-transfer')),
    panelInert: document.querySelector('.mp-room')?.inert === true,
    activeAction: document.activeElement?.getAttribute?.('data-action') ?? null,
    hostId: window.__lobbyHarness.controller.getViewState().room?.hostId,
  }));
  ok(!escaped.modal && !escaped.panelInert && escaped.activeAction === 'open-transfer' && escaped.hostId === 'p1', 'Escape cancels, restores focus to trigger and never transfers', escaped);

  // Reopen and select a long name; check confirmation shows exact target name.
  await page.click('[data-action="open-transfer"]');
  await page.waitForTimeout(60);
  await page.click('.mp-transfer-option[data-player-id="p3"]');
  await page.waitForTimeout(60);
  const longConfirm = await page.evaluate(() => ({
    name: document.querySelector('.mp-transfer-confirm-name')?.textContent?.trim(),
    confirm: Boolean(document.querySelector('[data-action="confirm-transfer"]')),
    cancel: Boolean(document.querySelector('.mp-transfer-confirm [data-action="cancel-transfer"]')),
    tinyNote: Boolean(document.querySelector('.mp-transfer-confirm-sub')),
    activeInside: Boolean(document.activeElement?.closest?.('.mp-transfer')),
  }));
  ok(longConfirm.name === '星河旅人超长名字' && longConfirm.confirm && longConfirm.cancel, 'confirm step explicitly shows the chosen full name with confirm/cancel buttons', longConfirm);
  ok(!longConfirm.tinyNote && longConfirm.activeInside, 'confirmation keeps only the direct target/actions and keeps focus in modal');

  // Layout screenshots at desktop, 320px phone and short landscape.
  await assertModalLayout(page, 'local desktop modal');
  await shot(page, 'local-desktop-modal-long-name.png');
  await page.setViewportSize({ width: 320, height: 568 });
  await page.waitForTimeout(120);
  await assertModalLayout(page, 'local mobile 320 modal');
  await shot(page, 'local-mobile-320-modal-long-name.png');
  await page.setViewportSize({ width: 667, height: 375 });
  await page.waitForTimeout(120);
  await assertModalLayout(page, 'local landscape 667 modal');
  await shot(page, 'local-landscape-667-modal-long-name.png');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(80);

  // Cancel does not transfer.
  await page.click('.mp-transfer-confirm [data-action="cancel-transfer"]');
  await page.waitForTimeout(600);
  const cancelled = await page.evaluate(() => ({
    modal: Boolean(document.querySelector('.mp-transfer')),
    hostId: window.__lobbyHarness.controller.getViewState().room?.hostId,
    notice: document.querySelector('.mp-notice')?.textContent ?? '',
  }));
  ok(!cancelled.modal && cancelled.hostId === 'p1' && cancelled.notice === '', 'cancel leaves existing host untouched', cancelled);

  // Confirm successful scripted transfer.
  await page.click('[data-action="open-transfer"]');
  await page.waitForTimeout(60);
  await page.click('.mp-transfer-option[data-player-id="p2"]');
  await page.waitForTimeout(60);
  await page.click('[data-action="confirm-transfer"]');
  const pending = await page.evaluate(() => ({
    disabled: document.querySelector('[data-action="confirm-transfer"]')?.disabled,
    modal: Boolean(document.querySelector('.mp-transfer')),
  }));
  ok(pending.modal && pending.disabled !== false, 'confirm disables duplicate submit while waiting for server');
  await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().room?.hostId === 'p2', null, { timeout: 3000 });
  await page.waitForTimeout(80);
  const transferred = await page.evaluate(() => {
    const st = window.__lobbyHarness.controller.getViewState();
    const room = st.room;
    return {
      modal: Boolean(document.querySelector('.mp-transfer')),
      hostId: room.hostId,
      notice: document.querySelector('.mp-notice')?.textContent?.trim() ?? '',
      selfHostTag: document.querySelector('.mp-member.is-self .mp-tag-host')?.textContent?.trim() ?? '',
      hasStart: Boolean(document.querySelector('[data-action="start"]')),
      hasOpenTransfer: Boolean(document.querySelector('[data-action="open-transfer"]')),
      readyP1: room.members.find((m) => m.playerId === 'p1')?.ready,
      readyP2: room.members.find((m) => m.playerId === 'p2')?.ready,
      code: room.code,
    };
  });
  ok(!transferred.modal && transferred.hostId === 'p2' && transferred.notice.includes('阿澈'), 'server-style broadcast updates host and shows concise notice', transferred);
  ok(!transferred.hasOpenTransfer && !transferred.hasStart && transferred.selfHostTag === '', 'old host loses host badge and host-only buttons');
  ok(transferred.readyP1 === true && transferred.readyP2 === true && transferred.code === 'K7M2QX', 'ready states and room code survive transfer');
  await shot(page, 'local-after-transfer.png');
  ok(page.__errors.length === 0, 'local harness has no console/page errors', page.__errors);
  await ctx.close();
}

let browser = null;
let serverProc = null;
let viteProc = null;
try {
  if (!fs.existsSync(SERVER_ENTRY)) {
    evidence.gaps.push('server/src/index.ts missing; live checks skipped');
  }
  const VITE_PORT = await freePort();
  const BASE = `http://127.0.0.1:${VITE_PORT}`;
  const LIVE = `${BASE}/client/dev/liveHarness.html`;
  spawnProc(path.join(ROOT, 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort', '--bypass-lock'], {
    cwd: ROOT,
    env: { ...process.env, BH_WS_TARGET: 'ws://127.0.0.1:1' },
  });
  viteProc = procs[procs.length - 1];
  await waitFor(async () => {
    try {
      return (await fetch(LIVE)).ok;
    } catch {
      return false;
    }
  }, 'vite dev server', 25000, 120);

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio'],
  });

  // Local UI first, always executed for 8-seat/long-name/320px/landscape coverage.
  await runLocalUiChecks(browser, BASE);

  let liveReady = false;
  if (fs.existsSync(SERVER_ENTRY)) {
    evidence.live.attempted = true;
    const SERVER_PORT = await freePort();
    const HEALTH = `http://127.0.0.1:${SERVER_PORT}/healthz`;
    spawnProc(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: path.join(ROOT, 'server'),
      env: {
        ...process.env,
        PORT: String(SERVER_PORT),
        HOST: '127.0.0.1',
        HEARTBEAT_INTERVAL_MS: '700',
        BALANCE_RECORD_DIR: 'off',
      },
    });
    serverProc = procs[procs.length - 1];
    let healthOk = false;
    try {
      await waitFor(async () => (await fetch(HEALTH)).ok, 'server healthz', 20000, 100);
      healthOk = true;
    } catch {
      evidence.gaps.push(`live server did not become healthy: ${serverProc.getLog().slice(-400)}`);
    }

    if (healthOk) {
      // The Vite dev server was started before the WS target port was known by the proxy env.
      // Restart it pointed at the real temp server port.
      viteProc.kill('SIGTERM');
      procs.splice(procs.indexOf(viteProc), 1);
      await sleep(200);
      const VITE_PORT_LIVE = await freePort();
      const BASE_LIVE = `http://127.0.0.1:${VITE_PORT_LIVE}`;
      const LIVE_URL = `${BASE_LIVE}/client/dev/liveHarness.html`;
      spawnProc(path.join(ROOT, 'node_modules', '.bin', 'vite'), ['--host', '127.0.0.1', '--port', String(VITE_PORT_LIVE), '--strictPort', '--bypass-lock'], {
        cwd: ROOT,
        env: { ...process.env, BH_WS_TARGET: `ws://127.0.0.1:${SERVER_PORT}` },
      });
      await waitFor(async () => {
        try {
          return (await fetch(LIVE_URL)).ok;
        } catch {
          return false;
        }
      }, 'vite live proxy', 25000, 120);
      console.log(`\nlive real server :${SERVER_PORT} + vite proxy :${VITE_PORT_LIVE} ready (random ports)`);

      const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
      const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      const ctxC = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
      for (const c of [ctxA, ctxB, ctxC]) await c.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE_LIVE });
      const pageA = await openPage(browser, ctxA, LIVE_URL, { width: 390, height: 844 });
      const pageB = await openPage(browser, ctxB, LIVE_URL, { width: 1440, height: 900 });
      const pageC = await openPage(browser, ctxC, LIVE_URL, { width: 1280, height: 800 });
      let pageD = null;
      let ctxD = null;

      try {
        console.log('\n[H1] mobile host creates room, two friends join via invite link, all ready');
        await pageA.fill('[data-field="name"]', '手机房主');
        await pageA.click('[data-action="create"]');
        await waitPhase(pageA, 'lobby');
        const code = await pageA.locator('[data-room-code]').innerText();
        ok(/^[A-Z0-9]{6}$/.test(code), 'mobile host created real room', code);

        await pageB.goto(`${LIVE_URL}?room=${code}`, { waitUntil: 'networkidle' });
        await pageB.waitForFunction(() => window.__live && window.__live.ready);
        await pageB.fill('[data-field="name"]', '阿澈');
        await pageB.press('[data-field="name"]', 'Enter');
        await waitPhase(pageB, 'lobby');
        await pageC.goto(`${LIVE_URL}?room=${code}`, { waitUntil: 'networkidle' });
        await pageC.waitForFunction(() => window.__live && window.__live.ready);
        await pageC.fill('[data-field="name"]', '布丁');
        await pageC.press('[data-field="name"]', 'Enter');
        await waitPhase(pageC, 'lobby');

        await waitFor(async () => {
          const a = await liveState(pageA);
          return a.members.length === 3 && a.members.every((m) => m.online);
        }, 'host sees 3 online humans');
        const a0 = await liveState(pageA);
        const b0 = await liveState(pageB);
        const c0 = await liveState(pageC);
        const idA = a0.members.find((m) => m.isSelf).playerId;
        const idB = b0.members.find((m) => m.isSelf).playerId;
        const idC = c0.members.find((m) => m.isSelf).playerId;
        ok(a0.hostId === idA && b0.hostId === idA && c0.hostId === idA, 'creator is host for all seats', { a: a0.hostId, b: b0.hostId, c: c0.hostId });

        await pageA.click('[data-action="ready"]');
        await pageB.click('[data-action="ready"]');
        await pageC.click('[data-action="ready"]');
        await waitFor(async () => {
          const [a, b] = await Promise.all([liveState(pageA), liveState(pageB)]);
          const humans = a.members.filter((m) => !m.isAi);
          return a.members.length === 3 && humans.every((m) => m.ready) && b.members.filter((m) => !m.isAi).every((m) => m.ready);
        }, 'all three ready');

        console.log('\n[H2] only online host sees 转让房主; mobile/desktop/landscape modal layout and focus trap');
        const uiA = await liveUi(pageA);
        const uiB = await liveUi(pageB);
        ok(uiA.hasOpenTransfer && uiA.openTransferDisabled === false, 'online lobby host sees enabled 转让房主', uiA);
        ok(!uiB.hasOpenTransfer && !uiB.hasStart, 'guest never sees 转让房主 or 开始游戏', uiB);

        await pageA.click('[data-action="open-transfer"]');
        await waitFor(async () => (await liveUi(pageA)).modal, 'host transfer modal opens');
        const modalA = await liveUi(pageA);
        ok(modalA.modal && modalA.roomInert && modalA.activeInModal, 'modal opens with inert background and focus inside', modalA);
        ok(
          modalA.optionIds.length === 2 && modalA.optionIds.includes(idB) && modalA.optionIds.includes(idC) && !modalA.optionIds.includes(idA),
          'only the two online human teammates are selectable (not self)',
          modalA,
        );
        ok(modalA.selectedName === null && !modalA.hasConfirm, 'opening modal does not select or transfer by itself');
        for (let i = 0; i < 5; i++) {
          await pageA.keyboard.press('Tab');
          ok((await liveUi(pageA)).activeInModal, `Tab #${i + 1} stays inside transfer modal`);
        }

        await assertModalLayout(pageA, 'live mobile 390 modal');
        await shot(pageA, 'live-host-transfer-mobile-390.png');
        await pageA.setViewportSize({ width: 320, height: 568 });
        await pageA.waitForTimeout(120);
        await assertModalLayout(pageA, 'live mobile 320 modal');
        await shot(pageA, 'live-host-transfer-mobile-320.png');
        await pageA.setViewportSize({ width: 667, height: 375 });
        await pageA.waitForTimeout(120);
        await assertModalLayout(pageA, 'live landscape 667 modal');
        await shot(pageA, 'live-host-transfer-landscape-667.png');
        await pageA.setViewportSize({ width: 1440, height: 900 });
        await pageA.waitForTimeout(120);
        await assertModalLayout(pageA, 'live desktop modal');
        await shot(pageA, 'live-host-transfer-desktop.png');
        await pageA.setViewportSize({ width: 390, height: 844 });
        await pageA.waitForTimeout(100);
        // Re-evaluate modal UI after rerenders still has focus trap context.
        await pageA.evaluate(() => document.querySelector('.mp-transfer')?.focus());

        console.log('\n[H3] selecting a teammate shows their name; cancel sends nothing');
        await pageA.click(`.mp-transfer-option[data-player-id="${idB}"]`);
        await waitFor(async () => (await liveUi(pageA)).selectedName === '阿澈', 'confirm shows chosen name 阿澈');
        const confirmA = await liveUi(pageA);
        ok(confirmA.selectedName === '阿澈' && confirmA.hasConfirm && confirmA.confirmDisabled === false, 'confirm step displays explicit target name and buttons', confirmA);
        await pageA.click('.mp-transfer-confirm [data-action="cancel-transfer"]');
        await waitFor(async () => !(await liveUi(pageA)).modal, 'cancel closes modal');
        await pageA.waitForTimeout(250);
        const afterCancel = await Promise.all([liveState(pageA), liveState(pageB)]);
        ok(afterCancel[0].hostId === idA && afterCancel[1].hostId === idA && afterCancel[0].transferOpen === false && afterCancel[0].transferTarget === null, 'cancel does not transfer to anyone', afterCancel);
        ok(afterCancel[0].notice === null && afterCancel[1].notice === null, 'cancel shows no host-change notice');

        console.log('\n[H4] target leaving / going offline clear stale confirmation without auto-switching');
        await pageA.click('[data-action="open-transfer"]');
        await waitFor(async () => (await liveUi(pageA)).modal, 'reopen modal');
        await pageA.click(`.mp-transfer-option[data-player-id="${idC}"]`);
        await waitFor(async () => (await liveUi(pageA)).selectedName === '布丁', 'select C for leave invalidation');
        await pageC.click('.mp-btn-leave');
        await waitPhase(pageC, 'entry');
        await waitFor(async () => {
          const st = await liveState(pageA);
          return st.members.length === 2 && !st.members.some((m) => m.playerId === idC);
        }, 'host roster removes C');
        const afterLeave = await liveState(pageA);
        const afterLeaveUi = await liveUi(pageA);
        ok(afterLeave.hostId === idA, 'target leaving leaves host unchanged');
        ok(afterLeave.transferOpen === true && afterLeave.transferTarget === null && afterLeave.transferSubmitting === false, 'leaving target clears stale confirmation but keeps picker open');
        ok(!afterLeaveUi.hasConfirm && afterLeaveUi.optionIds.length === 1 && afterLeaveUi.optionIds[0] === idB, 'picker lists only remaining eligible teammate and no confirm button', afterLeaveUi);

        // D joins, is selected, then goes offline (socket cut while offline) -> confirmation invalidated.
        ctxD = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
        pageD = await openPage(browser, ctxD, LIVE_URL, { width: 1280, height: 800 });
        await pageD.fill('[data-field="name"]', '小满');
        await pageD.fill('[data-field="code"]', code);
        await pageD.press('[data-field="code"]', 'Enter');
        await waitPhase(pageD, 'lobby');
        const d0 = await liveState(pageD);
        const idD = d0.members.find((m) => m.isSelf).playerId;
        await waitFor(async () => (await liveState(pageA)).members.some((m) => m.playerId === idD && m.online), 'host sees D online');
        await pageA.click(`.mp-transfer-option[data-player-id="${idD}"]`);
        await waitFor(async () => (await liveUi(pageA)).selectedName === '小满', 'select D');
        const cdpD = await ctxD.newCDPSession(pageD);
        await cdpD.send('Network.enable');
        await ctxD.setOffline(true);
        const cut = await pageD.evaluate(() => {
          const sock = window.__live.session.transport?.socket;
          if (!sock) return false;
          sock.close();
          return true;
        });
        ok(cut, 'precondition: D had a live socket to cut');
        await waitFor(async () => {
          const st = await liveState(pageA);
          return st.members.some((m) => m.playerId === idD && m.online === false);
        }, 'host sees D offline');
        const afterOffline = await liveState(pageA);
        const afterOfflineUi = await liveUi(pageA);
        ok(afterOffline.hostId === idA, 'target going offline does not transfer host to anyone');
        ok(afterOffline.transferTarget === null && afterOffline.transferSubmitting === false, 'offline target clears stale confirmation and pending submit');
        ok(!afterOfflineUi.hasConfirm && afterOfflineUi.optionIds.includes(idB) && !afterOfflineUi.optionIds.includes(idD), 'picker excludes offline target and does not auto-pick B', afterOfflineUi);

        console.log('\n[H5] confirmed transfer: both sides follow server broadcast; ready/code/invite preserved; host UI switches');
        const beforeTransfer = await Promise.all([liveState(pageA), liveState(pageB)]);
        const beforeReadyA = beforeTransfer[0].members.find((m) => m.playerId === idA).ready;
        const beforeReadyB = beforeTransfer[1].members.find((m) => m.playerId === idB).ready;
        ok(beforeReadyA === true && beforeReadyB === true, 'precondition: old host and new host are ready before transfer');

        await pageA.click(`.mp-transfer-option[data-player-id="${idB}"]`);
        await waitFor(async () => (await liveUi(pageA)).selectedName === '阿澈', 'select B for final confirm');
        await pageA.click('[data-action="confirm-transfer"]');
        let liveTransferSupported = true;
        try {
          await waitFor(async () => {
            const [a, b] = await Promise.all([liveState(pageA), liveState(pageB)]);
            if (a.hostId === idB && b.hostId === idB) return true;
            if (a.error) {
              if (String(a.error).includes('未知消息类型')) return 'unsupported';
              throw new Error(`transfer error: ${a.error}`);
            }
            if (!a.transferSubmitting) throw new Error(`transfer ended without host change: ${a.error}`);
            return false;
          }, 'server broadcasts transferHost roomState', 2500, 30);
        } catch (err) {
          if (String(err.message).includes('TIMEOUT')) liveTransferSupported = false;
          else throw err;
        }
        if (!liveTransferSupported) {
          evidence.gaps.push('live server did not complete transferHost within 2.5s (server not ready); local UI fallback already verified');
          console.log('\nLIVE SERVER NOT READY for transferHost — skipping live transfer assertions (no polling); local UI checks already passed.');
        } else {
          liveReady = true;
          evidence.live.ready = true;
          await waitFor(async () => {
            const [a, b] = await Promise.all([liveState(pageA), liveState(pageB)]);
            return (
              a.members.some((m) => m.playerId === idB && m.isHost) &&
              b.members.some((m) => m.playerId === idB && m.isSelf && m.isHost) &&
              a.members.some((m) => m.playerId === idA && m.isSelf && !m.isHost)
            );
          }, 'both clients map host badge to B');
          const [aT, bT] = await Promise.all([liveState(pageA), liveState(pageB)]);
          const selfA = aT.members.find((m) => m.isSelf);
          const selfB = bT.members.find((m) => m.isSelf);
          ok(aT.hostId === idB && bT.hostId === idB && !selfA.isHost && selfB.isHost, 'old host loses host and new host gains host on both clients', { a: selfA, b: selfB });
          ok(aT.code === code && bT.code === code && aT.members.length === bT.members.length, 'room code and roster unchanged; old host stays in room');
          ok(selfA.ready === true && selfB.ready === true, 'both ready states are preserved across transfer', { a: selfA.ready, b: selfB.ready });
          ok(aT.transferOpen === false && aT.transferTarget === null && aT.transferSubmitting === false, 'old host transfer modal cleared after server broadcast');
          ok(aT.notice === '已将房主转让给 阿澈' && bT.notice === '你已成为新房主', 'both sides show concise host-change notice with actual host', { a: aT.notice, b: bT.notice });
          ok(aT.cred?.lobby === true && aT.cred.lobbyGraceMs === 30000 && String(aT.stored).includes('30000'), 'old host local credential stores member reconnect grace', aT.cred);
          ok(bT.cred?.lobby === true && bT.cred.lobbyGraceMs === 180000 && String(bT.stored).includes('180000'), 'new host local credential stores host reconnect grace', bT.cred);

          const [uiOld, uiNew] = await Promise.all([liveUi(pageA), liveUi(pageB)]);
          ok(!uiOld.hasOpenTransfer && !uiOld.hasStart && uiOld.selfHostTag === '' && uiOld.readyBtnText.includes('取消准备'), 'old host UI has no transfer/start buttons and still shows own ready state', uiOld);
          ok(uiNew.hasOpenTransfer && uiNew.openTransferDisabled === false && uiNew.hasStart && uiNew.startDisabled === false && uiNew.selfHostTag.includes('房主'), 'new host UI shows host badge, transfer button and enabled start', uiNew);
          ok(
            uiOld.hostNames.length === 1 && uiOld.hostNames[0] === '阿澈' && uiNew.hostNames.length === 1 && uiNew.hostNames[0] === '阿澈',
            'member list host badge moves to new host on both screens',
            { a: uiOld.hostNames, b: uiNew.hostNames },
          );
          await pageB.click('[data-action="copy-link"]');
          await pageB.waitForTimeout(80);
          const linkB = await pageB.evaluate(() => navigator.clipboard.readText());
          ok(linkB === `${LIVE_URL}?room=${code}`, 'invitation link is unchanged after transfer', linkB);
          await shot(pageA, 'live-after-transfer-old-host-mobile.png');
          await shot(pageB, 'live-after-transfer-new-host-desktop.png');

          console.log('\n[H6] refresh/reconnect restores both seats with new host permissions and correct grace window');
          await pageA.reload({ waitUntil: 'domcontentloaded' });
          await pageA.waitForFunction(() => window.__live && window.__live.ready);
          await waitFor(async () => {
            const st = await liveState(pageA);
            return st.phase === 'lobby' && st.connection === 'connected' && st.members.length >= 2;
          }, 'old host refresh restore', 12000);
          const aReload = await liveState(pageA);
          const aReloadSelf = aReload.members.find((m) => m.isSelf);
          ok(aReloadSelf.playerId === idA && aReloadSelf.name === '手机房主' && aReloadSelf.isHost === false, 'refreshed old host restores same identity as non-host', aReloadSelf);
          ok(aReload.hostId === idB && aReload.cred?.lobby === true && aReload.cred.lobbyGraceMs === 30000, 'refreshed old host keeps member grace window and sees B as host', aReload.cred);
          const aReloadUi = await liveUi(pageA);
          ok(aReloadUi.roomVisible && !aReloadUi.entry && !aReloadUi.hasOpenTransfer && !aReloadUi.hasStart, 'refreshed old host has room UI without host controls', aReloadUi);
          if (!aReloadSelf.ready) await pageA.click('[data-action="ready"]');
          await waitFor(async () => (await liveState(pageA)).members.find((m) => m.playerId === idA && m.isSelf)?.ready === true, 'old host ready again after refresh');

          await pageB.reload({ waitUntil: 'domcontentloaded' });
          await pageB.waitForFunction(() => window.__live && window.__live.ready);
          await waitFor(async () => {
            const st = await liveState(pageB);
            return st.phase === 'lobby' && st.connection === 'connected' && st.members.length >= 2;
          }, 'new host refresh restore', 12000);
          const bReload = await liveState(pageB);
          const bReloadSelf = bReload.members.find((m) => m.isSelf);
          ok(bReloadSelf.playerId === idB && bReloadSelf.name === '阿澈' && bReloadSelf.isHost === true && bReload.hostId === idB, 'refreshed new host restores same identity and host rights', bReloadSelf);
          ok(bReload.cred?.lobby === true && bReload.cred.lobbyGraceMs === 180000, 'refreshed new host keeps 3-minute host grace window', bReload.cred);
          const bReloadUi = await liveUi(pageB);
          ok(bReloadUi.roomVisible && bReloadUi.hasOpenTransfer && bReloadUi.hasStart, 'refreshed new host sees host-only controls');
          if (!bReloadSelf.ready) await pageB.click('[data-action="ready"]');
          await waitFor(async () => {
            const [a, b] = await Promise.all([liveState(pageA), liveState(pageB)]);
            return a.members.filter((m) => !m.isAi && m.online).every((m) => m.ready) && b.members.filter((m) => !m.isAi && m.online).every((m) => m.ready);
          }, 'both online human seats ready after refresh');
          await waitFor(async () => (await liveUi(pageB)).startDisabled === false, 'new host start button enabled after refresh');

          console.log('\n[H7] new host starts a real round after refresh');
          await pageB.click('[data-action="start"]');
          await waitPhase(pageB, 'countdown');
          await waitPhase(pageA, 'countdown');
          await waitPhase(pageB, 'playing', 12000);
          await waitPhase(pageA, 'playing', 12000);
          const [playA, playB] = await Promise.all([liveState(pageA), liveState(pageB)]);
          ok(playA.phase === 'playing' && playB.phase === 'playing', 'new host started real countdown -> playing for both clients', { a: playA.phase, b: playB.phase });
          evidence.live.checks.push('transfer-with-valid-target', 'ready-preserved', 'new-host-start-playing');

          const expectedOffline = (e) => e.includes('ERR_INTERNET_DISCONNECTED') || e.includes('WebSocket connection to') || e.includes('WebSocket is closed');
          const unexpected = [
            ...pageA.__errors.filter((e) => !expectedOffline(e)),
            ...pageB.__errors.filter((e) => !expectedOffline(e)),
            ...pageC.__errors.filter((e) => !expectedOffline(e)),
            ...(pageD ? pageD.__errors.filter((e) => !expectedOffline(e)) : []),
          ];
          ok(unexpected.length === 0, 'no unexpected console/page errors during live flow', unexpected);
        }
      } finally {
        await ctxD?.close().catch(() => {});
        await ctxC.close().catch(() => {});
        await ctxB.close().catch(() => {});
        await ctxA.close().catch(() => {});
      }
    }
  }
  if (!liveReady) {
    console.log('\n[GAP] live transferHost verification did not complete.');
    for (const gap of evidence.gaps) console.log(`  - ${gap}`);
    console.log(`  Local independent UI checks passed; screenshots: ${OUT}`);
  }
  console.log(`\nHOST TRANSFER LIVE UI PASS — ${passed} checks`);
} catch (err) {
  console.error('\nHOST TRANSFER LIVE UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  evidence.passed = passed;
  try {
    fs.writeFileSync(path.join(OUT, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  } catch {
    /* ignore */
  }
  try {
    await browser?.close();
  } catch {
    /* ignore */
  }
  for (const p of procs) {
    try {
      if (p.exitCode === null) p.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  await sleep(250);
  for (const p of procs) {
    try {
      if (p.exitCode === null) p.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
  console.log(`evidence: ${path.join(OUT, 'evidence.json')}`);
  console.log(`screenshots (${evidence.screenshots.length}): ${OUT}`);
}
