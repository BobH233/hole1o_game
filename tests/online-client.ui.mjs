// UI / layout / interaction verification for the online friend-room lobby.
// Runs against the removable harness at /client/dev/lobbyHarness.html (no T3 preview tools).
// Usage: node tests/online-client.ui.mjs
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tests', 'online-client-screens');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.ONLINE_UI_PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}`;
const HARNESS = `${BASE}/client/dev/lobbyHarness.html`;
fs.mkdirSync(OUT, { recursive: true });

let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}

async function startVite() {
  const bin = path.join(ROOT, 'node_modules', '.bin', 'vite');
  const proc = spawn(bin, ['--host', '127.0.0.1', '--port', String(PORT), '--strictPort', '--bypass-lock'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => (log += String(d)));
  proc.stderr.on('data', (d) => (log += String(d)));
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`vite exited early:\n${log}`);
    try {
      const res = await fetch(`${HARNESS}`);
      if (res.ok) return proc;
    } catch {
      // server not ready yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  proc.kill('SIGKILL');
  throw new Error(`vite did not start in time:\n${log}`);
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio'],
});

let vite = null;
try {
  vite = await startVite();
  console.log(`vite ready on ${BASE}`);
  await freshInviteFlow();
  await enterIntentAndImeFlow();
  await hostCreateFlow();
  await countdownFlow();
  await resultFlows();
  await reconnectFlow();
  await mobilePortraitFlows();
  await landscapeFlows();
  await lobbyStabilityFlow();
  await nicknameTruncationFlow();
  console.log(`\nONLINE LOBBY UI PASS — ${passed} checks`);
} catch (err) {
  console.error('\nONLINE LOBBY UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (vite) vite.kill('SIGTERM');
}

// ===========================================================================
// Helpers
// ===========================================================================

async function openHarness(context, query = '', viewport = null) {
  const page = await context.newPage();
  if (viewport) await page.setViewportSize(viewport);
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.__errors = errors;
  await page.goto(`${HARNESS}${query}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__lobbyHarness));
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function newContext(viewport, extra = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, ...extra });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  return context;
}

async function phaseOf(page) {
  return page.evaluate(() => window.__lobbyHarness.controller.getViewState().phase);
}

async function waitPhase(page, phase, timeout = 5000) {
  await page.waitForFunction((p) => window.__lobbyHarness.controller.getViewState().phase === p, phase, { timeout });
  await page.waitForTimeout(60);
}

async function text(page, selector) {
  return (await page.locator(selector).first().innerText()).trim();
}

async function layoutReport(page) {
  return page.evaluate(() => {
    const root = document.querySelector('.mp-lobby');
    const panel = document.querySelector('.mp-panel');
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    };
    return {
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      rootScrollW: root ? root.scrollWidth : 0,
      rootClientW: root ? root.clientWidth : 0,
      panel: r(panel),
      panelScrollH: panel ? panel.scrollHeight : 0,
      panelClientH: panel ? panel.clientHeight : 0,
      buttons: [...document.querySelectorAll('.mp-lobby button')]
        .filter((b) => b.offsetParent !== null)
        .map((b) => {
          const rect = b.getBoundingClientRect();
          return { action: b.dataset.action || b.className, w: rect.width, h: rect.height, text: (b.textContent || '').trim().slice(0, 12) };
        }),
    };
  });
}

function assertNoOverflow(report, label) {
  ok(report.docScrollW <= report.innerW, `${label}: no horizontal page overflow`, report);
  ok(report.rootScrollW <= report.rootClientW + 1, `${label}: lobby root has no horizontal overflow`, report);
  if (report.panel) {
    ok(
      report.panel.left >= -1 && report.panel.right <= report.innerW + 1 && report.panel.top >= -1 && report.panel.bottom <= report.innerH + 1,
      `${label}: panel stays inside the viewport`,
      report.panel,
    );
  }
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(OUT, name) });
}

function assertNoPageErrors(page, label) {
  ok(page.__errors.length === 0, `${label}: no page/console errors`, page.__errors);
}

// ===========================================================================
// A. Incognito first-time invite link, Chinese nickname, same-name players
// ===========================================================================
async function freshInviteFlow() {
  console.log('\n[A] incognito first-time invite link (desktop 1440x900)');
  const context = await newContext({ width: 1440, height: 900 });
  const page = await openHarness(context, '?room=K7M2QX');
  await page.waitForTimeout(250);

  const boot = await page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const active = document.activeElement;
    return {
      title: q('.mp-title')?.textContent.trim(),
      eyebrow: q('.mp-eyebrow')?.textContent.trim(),
      name: q('[data-field="name"]')?.value,
      nameFocused: active?.dataset?.field === 'name',
      code: q('[data-field="code"]')?.value,
      codeEditable: !q('[data-field="code"]')?.disabled && !q('[data-field="code"]')?.readOnly,
      joinPrimary: q('[data-action="join"]')?.classList.contains('mp-btn-primary'),
      createVisible: Boolean(q('.mp-create')),
      switchVisible: Boolean(q('[data-action="use-create"]')),
      selectedColor: q('.mp-color.is-selected')?.dataset.color,
      colors: document.querySelectorAll('.mp-color').length,
      inputs: [...document.querySelectorAll('.mp-lobby input')].map((i) => i.dataset.field),
      passwordInputs: document.querySelectorAll('.mp-lobby input[type="password"]').length,
      storage: localStorage.getItem('bh.online.profile.v1'),
      hasModeSwitch: Boolean(q('.mode-switch')),
    };
  });
  ok(boot.title === '加入好友的房间', 'invite link opens the join form directly', boot);
  ok(boot.eyebrow === '好友对战 · 收到邀请', 'invite eyebrow is shown');
  ok(boot.name === '' && boot.nameFocused, 'fresh incognito nickname field is empty and auto-focused', boot);
  ok(boot.code === 'K7M2QX' && boot.codeEditable, 'target room code is prefilled and still editable', boot);
  ok(boot.joinPrimary && !boot.createVisible && boot.switchVisible, 'invite mode shows join as the primary action only', boot);
  ok(boot.selectedColor === 'pink' && boot.colors === 8, 'default colour is preselected without manual choice', boot);
  ok(boot.inputs.length === 2 && boot.passwordInputs === 0 && !boot.hasModeSwitch && boot.storage === null, 'guest flow: only nickname + room code, no account/mode/storage', boot);
  assertNoOverflow(await layoutReport(page), 'entry-invite-desktop');
  await screenshot(page, 'entry-invite-desktop.png');

  // Whitespace-only nickname is rejected.
  await page.fill('[data-field="name"]', '   ');
  await page.press('[data-field="name"]', 'Enter');
  await page.waitForTimeout(80);
  ok((await phaseOf(page)) === 'entry', 'whitespace-only nickname does not join');
  ok((await text(page, '[data-error]')) === '先给自己起个昵称', 'empty-name error is shown');
  ok((await page.locator('[data-field="name"]').inputValue()) === '   ', 'whitespace input stays editable');

  // Chinese nickname + Enter joins in one step with no colour/code editing.
  await page.fill('[data-field="name"]', '星河旅人');
  await page.press('[data-field="name"]', 'Enter');
  await waitPhase(page, 'lobby');
  assertNoOverflow(await layoutReport(page), 'lobby-guest-desktop');
  const joined = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.mp-member')].map((r) => ({
      id: r.dataset.member,
      name: r.querySelector('.mp-member-name-text')?.textContent,
      self: r.classList.contains('is-self'),
      hostTag: Boolean(r.querySelector('.mp-tag-host')),
      meTag: Boolean(r.querySelector('.mp-tag-me')),
      status: r.querySelector('.mp-ready')?.textContent.trim(),
    }));
    return {
      code: document.querySelector('[data-room-code]')?.textContent,
      rows,
      profile: localStorage.getItem('bh.online.profile.v1'),
      aiDisabled: document.querySelector('[data-action="toggle-ai"]')?.disabled,
      hasStart: Boolean(document.querySelector('[data-action="start"]')),
      gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
      readyText: document.querySelector('[data-action="ready"]')?.textContent.trim(),
    };
  });
  ok(joined.code === 'K7M2QX', 'joining via invite enters the target room', joined);
  ok(joined.rows.length === 3, 'room list renders server members', joined.rows);
  const sameName = joined.rows.filter((r) => r.name === '星河旅人');
  ok(sameName.length === 2 && sameName[0].id !== sameName[1].id, 'two different players can share the same nickname', joined.rows);
  ok(sameName.filter((r) => r.meTag).length === 1 && joined.rows.find((r) => r.self)?.name === '星河旅人', 'only the local player carries the 你 tag', joined.rows);
  ok(joined.rows[0].hostTag && joined.rows[0].self === false, 'self is not forced to be host or first seat');
  ok(joined.aiDisabled === true && joined.hasStart === false, 'guest cannot toggle AI fill or start the match');
  ok(joined.gate === '等待房主开始' && joined.readyText === '准备', 'guest sees waiting gate and can ready up', joined);
  ok(JSON.parse(joined.profile).name === '星河旅人', 'nickname is remembered locally for the next visit');

  await page.click('[data-action="ready"]');
  await page.waitForTimeout(80);
  const guestReady = await page.evaluate(() => ({
    gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
    readyText: document.querySelector('[data-action="ready"]')?.textContent.trim(),
    selfStatus: document.querySelector('.mp-member.is-self .mp-ready')?.textContent.trim(),
  }));
  ok(guestReady.readyText.includes('取消准备') && guestReady.selfStatus === '已准备', 'guest ready toggle updates the seat', guestReady);
  ok(guestReady.gate === '全员就绪，等待房主开始', 'guest never gets the host start button', guestReady);
  await screenshot(page, 'lobby-guest-desktop.png');

  // Leave returns to entry; entry back exits to the game menu hook.
  await page.click('.mp-room-head-actions [data-action="leave"]');
  await page.waitForTimeout(80);
  ok((await phaseOf(page)) === 'entry', 'leaving the room returns to the entry form');
  const remembered = await page.locator('[data-field="name"]').inputValue();
  ok(remembered === '星河旅人', 'nickname is remembered after leaving', remembered);
  await page.click('[data-action="close"]');
  ok(await page.evaluate(() => window.__lobbyHarness.hasExited()), '返回主界面 calls the main-flow exit hook');

  // Storage unavailable: nickname still works (in-memory profile).
  const noStore = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p2 = await noStore.newPage();
  const errs = [];
  p2.on('pageerror', (e) => errs.push(e.message));
  await p2.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('storage disabled');
      },
    });
  });
  await p2.goto(`${HARNESS}?room=K7M2QX`, { waitUntil: 'networkidle' });
  await p2.waitForFunction(() => Boolean(window.__lobbyHarness));
  const noStoreEntry = await p2.evaluate(() => ({
    name: document.querySelector('[data-field="name"]')?.value,
    code: document.querySelector('[data-field="code"]')?.value,
    color: document.querySelector('.mp-color.is-selected')?.dataset.color,
  }));
  ok(noStoreEntry.name === '' && noStoreEntry.code === 'K7M2QX' && noStoreEntry.color === 'pink', 'storage-unavailable incognito still prefills invite and default colour', noStoreEntry);
  await p2.fill('[data-field="name"]', '  无名   ');
  await p2.press('[data-field="name"]', 'Enter');
  await waitPhase(p2, 'lobby');
  const noStoreJoined = await p2.evaluate(() => ({
    code: document.querySelector('[data-room-code]')?.textContent,
    names: [...document.querySelectorAll('.mp-member-name-text')].map((n) => n.textContent),
  }));
  ok(noStoreJoined.code === 'K7M2QX' && noStoreJoined.names.includes('无名'), 'join works with storage disabled and nickname is trimmed', noStoreJoined);
  ok(errs.length === 0, 'storage-disabled flow throws no page errors', errs);
  await noStore.close();

  // Expired invite: error, keep nickname, edit code in place, submit again.
  console.log('\n[A2] expired invite → edit code in place');
  const ctx3 = await newContext({ width: 1280, height: 800 });
  const p3 = await openHarness(ctx3, '?room=OLD123');
  await p3.fill('[data-field="name"]', '小柚');
  await p3.press('[data-field="name"]', 'Enter');
  await p3.waitForFunction(() => window.__lobbyHarness.controller.getViewState().error !== null);
  await p3.waitForTimeout(60);
  const expired = await p3.evaluate(() => ({
    phase: window.__lobbyHarness.controller.getViewState().phase,
    error: document.querySelector('[data-error]')?.textContent.trim(),
    name: document.querySelector('[data-field="name"]')?.value,
    code: document.querySelector('[data-field="code"]')?.value,
    codeEditable: !document.querySelector('[data-field="code"]')?.disabled,
    inviteMode: Boolean(document.querySelector('.mp-entry.is-invite')),
  }));
  ok(expired.phase === 'entry' && expired.error.includes('失效'), 'expired invite shows a clear error and stays on the form', expired);
  ok(expired.name === '小柚' && expired.code === 'OLD123' && expired.codeEditable && expired.inviteMode, 'nickname and invite code stay editable in place', expired);
  await screenshot(p3, 'entry-invite-expired.png');
  await p3.fill('[data-field="code"]', 'NEW456');
  const cleared = await text(p3, '[data-error]');
  ok(cleared === '', 'editing the code clears the stale error');
  await p3.press('[data-field="code"]', 'Enter');
  await waitPhase(p3, 'lobby');
  const rejoined = await p3.evaluate(() => ({
    code: document.querySelector('[data-room-code]')?.textContent,
    selfName: document.querySelector('.mp-member.is-self .mp-member-name-text')?.textContent,
  }));
  ok(rejoined.code === 'NEW456' && rejoined.selfName === '小柚', 'edited code joins the new room without retyping nickname', rejoined);

  // Invite mode switch helpers.
  const ctx4 = await newContext({ width: 1280, height: 800 });
  const p4 = await openHarness(ctx4, '?room=K7M2QX');
  await p4.click('[data-action="use-create"]');
  const switched = await p4.evaluate(() => ({
    create: Boolean(document.querySelector('.mp-create')),
    code: document.querySelector('[data-field="code"]')?.value,
    useInvite: document.querySelector('[data-action="use-invite"]')?.textContent.trim(),
    title: document.querySelector('.mp-title')?.textContent.trim(),
  }));
  ok(switched.create && switched.code === '' && switched.useInvite.includes('K7M2QX') && switched.title === '一起吞噬', 'invite visitor can switch to creating a room and switch back', switched);
  await p4.click('[data-action="use-invite"]');
  const back = await p4.evaluate(() => ({
    code: document.querySelector('[data-field="code"]')?.value,
    inviteMode: Boolean(document.querySelector('.mp-entry.is-invite')),
  }));
  ok(back.code === 'K7M2QX' && back.inviteMode, '使用邀请码 restores the invite form');
  assertNoPageErrors(page, 'fresh invite flow');
  await context.close();
  await ctx3.close();
  await ctx4.close();
}

// ===========================================================================
// B. Enter intent, IME composition guard, invite/hand-typed code routing
// ===========================================================================
async function spyController(page) {
  await page.evaluate(() => {
    const c = window.__lobbyHarness.controller;
    window.__calls = { create: 0, join: 0, codes: [] };
    if (!c.__wrapped) {
      const origCreate = c.createRoom.bind(c);
      const origJoin = c.joinRoom.bind(c);
      c.createRoom = () => {
        window.__calls.create += 1;
        origCreate();
      };
      c.joinRoom = (code) => {
        window.__calls.join += 1;
        window.__calls.codes.push(code);
        origJoin(code);
      };
      c.__wrapped = true;
    }
  });
}
function callsOf(page) {
  return page.evaluate(() => window.__calls);
}
function intentOf(page) {
  return page.evaluate(() => document.querySelector('.mp-entry')?.dataset.intent);
}
function activeField(page) {
  return page.evaluate(() => document.activeElement?.dataset?.field ?? null);
}
function errorOf(page) {
  return page.evaluate(() => document.querySelector('[data-error]')?.textContent.trim() ?? '');
}

async function dispatchImeEnter(page, init) {
  await page.evaluate((opts) => {
    const el = document.activeElement;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ...opts }));
  }, init);
}

async function enterIntentAndImeFlow() {
  console.log('\n[B] Enter intent, Chinese IME composition guard, invite/hand-typed code routing');

  // ---- B1: IME composition in the invite form: confirming a candidate with Enter must not join.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(180);
    await spyController(page);
    ok((await intentOf(page)) === 'join', 'invite link starts in join intent');

    // Chinese IME composition: keydown Enter carries isComposing=true / keyCode 229.
    await page.focus('[data-field="name"]');
    await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.value = 'xinghe';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'xinghe', isComposing: true }));
    });
    await dispatchImeEnter(page, { isComposing: true, keyCode: 229, which: 229 });
    await page.waitForTimeout(220);
    let c = await callsOf(page);
    ok(c.join === 0 && c.create === 0 && (await phaseOf(page)) === 'entry' && (await errorOf(page)) === '', 'Enter during IME composition (isComposing) does not join or create', c);
    // Composition ends; confirmed text replaces the pinyin buffer; IME Enter without composing again also must not submit in Safari-style order.
    await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '星河' }));
      el.value = '星河';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '星河', isComposing: false }));
    });
    await page.waitForTimeout(50);
    // Real Enter after composition confirmation submits the join.
    await page.fill('[data-field="name"]', '星河旅人');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c = await callsOf(page);
    ok(c.join === 1 && c.create === 0 && c.codes[0] === 'K7M2QX', 'after composition ends, a real Enter joins the invited room once', c);
    ok((await page.locator('[data-room-code]').innerText()) === 'K7M2QX' && (await text(page, '.mp-member.is-self .mp-member-name-text')) === '星河旅人', 'invite join with Chinese nickname succeeded');
    assertNoPageErrors(page, 'IME invite flow');
    await ctx.close();
  }

  // ---- B2: WebKit-style confirm order: compositionend then keydown Enter with keyCode 229.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(150);
    await spyController(page);
    await page.focus('[data-field="name"]');
    await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.value = 'xing';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'xing', isComposing: true }));
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '星' }));
      el.value = '星';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '星', isComposing: false }));
    });
    await dispatchImeEnter(page, { isComposing: false, keyCode: 229, which: 229 });
    await page.waitForTimeout(220);
    let c = await callsOf(page);
    ok(c.join === 0 && c.create === 0 && (await phaseOf(page)) === 'entry', 'Safari-style confirm Enter (keyCode 229 after compositionend) is ignored', c);
    // The next physical Enter (keyCode 13, not composing) submits.
    await page.fill('[data-field="name"]', '星河');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c = await callsOf(page);
    ok(c.join === 1 && c.create === 0, 'next real Enter after IME confirm joins normally', c);
    await ctx.close();
  }

  // ---- B3: IME composition in plain entry (create default) must not create a room.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '');
    await page.waitForTimeout(150);
    await spyController(page);
    ok((await intentOf(page)) === 'create', 'plain entry with empty code starts in create intent');
    await page.focus('[data-field="name"]');
    await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.value = 'xiao';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'xiao', isComposing: true }));
    });
    await dispatchImeEnter(page, { isComposing: true, keyCode: 229, which: 229 });
    await page.waitForTimeout(220);
    let c = await callsOf(page);
    ok(c.create === 0 && c.join === 0 && (await phaseOf(page)) === 'entry', 'IME confirm Enter in the nickname field does not create a room', c);
    await page.evaluate(() => {
      document.querySelector('[data-field="name"]').dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '小桃' }));
    });
    await page.fill('[data-field="name"]', '小桃');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c = await callsOf(page);
    ok(c.create === 1 && c.join === 0, 'after composition, Enter in a plain empty entry creates the room', c);
    await ctx.close();
  }

  // ---- B4: Invite code edited half-way + Enter from nickname → prompt to complete, never create.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(150);
    await spyController(page);
    await page.fill('[data-field="name"]', '星河旅人');
    await page.fill('[data-field="code"]', 'K7M2Q'); // invite code shortened by one char
    ok((await intentOf(page)) === 'join', 'half-edited invite code keeps join intent');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForTimeout(260);
    let c = await callsOf(page);
    ok(c.create === 0 && c.join === 0 && (await phaseOf(page)) === 'entry', 'Enter from nickname with a half-typed invite code does not create a room', c);
    ok((await errorOf(page)) === '请输入六位房间码', 'Enter prompts to complete the six-character code', await errorOf(page));
    ok((await activeField(page)) === 'code', 'focus moves to the room-code field for completion', await activeField(page));

    // Incomplete code + Enter in the code field → same prompt, no submit.
    await page.press('[data-field="code"]', 'Enter');
    await page.waitForTimeout(120);
    c = await callsOf(page);
    ok(c.create === 0 && c.join === 0 && (await errorOf(page)) === '请输入六位房间码', 'Enter in the code field with five characters prompts instead of submitting');

    // Complete the edited code; Enter back in nickname joins that new room.
    await page.fill('[data-field="code"]', 'NEW42');
    ok((await errorOf(page)) === '', 'editing the code clears the prompt');
    await page.fill('[data-field="code"]', 'NEW426');
    await page.focus('[data-field="name"]');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c = await callsOf(page);
    ok(c.join === 1 && c.create === 0 && c.codes[0] === 'NEW426', 'Enter from nickname after completing the code joins (never creates)', c);
    ok((await page.locator('[data-room-code]').innerText()) === 'NEW426', 'joined the edited room code');

    // Invite code cleared entirely → still join intent, prompt to complete instead of creating.
    const ctx2 = await newContext({ width: 1280, height: 800 });
    const p2 = await openHarness(ctx2, '?room=K7M2QX');
    await p2.waitForTimeout(150);
    await spyController(p2);
    await p2.fill('[data-field="name"]', '小柚');
    await p2.fill('[data-field="code"]', '');
    await p2.press('[data-field="name"]', 'Enter');
    await p2.waitForTimeout(250);
    const c2 = await callsOf(p2);
    ok(c2.create === 0 && c2.join === 0 && (await phaseOf(p2)) === 'entry' && (await errorOf(p2)) === '请输入六位房间码' && (await activeField(p2)) === 'code', 'clearing an invite code keeps join intent and prompts for the code', c2);
    await ctx.close();
    await ctx2.close();
  }

  // ---- B5: Hand-typed code in plain entry: Enter from nickname joins or prompts, never creates.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '');
    await page.waitForTimeout(150);
    await spyController(page);
    await page.fill('[data-field="name"]', '小柚');
    await page.fill('[data-field="code"]', 'AB12');
    ok((await intentOf(page)) === 'join', 'typing a partial code switches plain entry to join intent');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForTimeout(250);
    let c = await callsOf(page);
    ok(c.create === 0 && c.join === 0 && (await phaseOf(page)) === 'entry' && (await errorOf(page)) === '请输入六位房间码' && (await activeField(page)) === 'code', 'hand-typed partial code + Enter from nickname prompts and focuses the code field', c);
    await page.fill('[data-field="code"]', 'AB1234');
    await page.focus('[data-field="name"]');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c = await callsOf(page);
    ok(c.join === 1 && c.create === 0 && c.codes[0] === 'AB1234' && (await page.locator('[data-room-code]').innerText()) === 'AB1234', 'hand-typed complete code + Enter from nickname joins that room', c);
    await ctx.close();

    // Empty code in plain entry: Enter in code field prompts; Enter in nickname (empty code) still creates.
    const ctx2 = await newContext({ width: 1280, height: 800 });
    const p2 = await openHarness(ctx2, '');
    await p2.waitForTimeout(150);
    await spyController(p2);
    await p2.fill('[data-field="name"]', '小桃');
    await p2.focus('[data-field="code"]');
    await p2.press('[data-field="code"]', 'Enter');
    await p2.waitForTimeout(220);
    let c2 = await callsOf(p2);
    ok(c2.create === 0 && c2.join === 0 && (await errorOf(p2)) === '请输入六位房间码', 'Enter in an empty code field prompts instead of creating', c2);
    await p2.focus('[data-field="name"]');
    await p2.press('[data-field="name"]', 'Enter');
    await p2.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c2 = await callsOf(p2);
    ok(c2.create === 1 && c2.join === 0, 'plain entry with an empty code still creates on Enter from the nickname field', c2);
    await ctx2.close();
  }

  // ---- B6: Explicit switch to create: Enter creates; typing a code afterwards switches back to join.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(150);
    await spyController(page);
    await page.fill('[data-field="name"]', '小桃');
    await page.click('[data-action="use-create"]');
    ok((await intentOf(page)) === 'create' && (await page.locator('.mp-create').count()) === 1, '改为创建自己的房间 switches the invite form to create intent', await intentOf(page));
    ok((await page.locator('[data-field="code"]').inputValue()) === '', 'switching to create clears the invite code');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    let c = await callsOf(page);
    ok(c.create === 1 && c.join === 0, 'after an explicit switch to create, Enter in the nickname field creates the room', c);
    await ctx.close();

    const ctx2 = await newContext({ width: 1280, height: 800 });
    const p2 = await openHarness(ctx2, '?room=K7M2QX');
    await p2.waitForTimeout(150);
    await spyController(p2);
    await p2.fill('[data-field="name"]', '小桃');
    await p2.click('[data-action="use-create"]');
    await p2.fill('[data-field="code"]', 'ZZ99'); // focusing/typing the code field leaves create intent
    ok((await intentOf(p2)) === 'join', 'typing into the code field switches back to join intent');
    await p2.press('[data-field="name"]', 'Enter');
    await p2.waitForTimeout(250);
    let c2 = await callsOf(p2);
    ok(c2.create === 0 && c2.join === 0 && (await errorOf(p2)) === '请输入六位房间码' && (await activeField(p2)) === 'code', 'after switching back to joining, Enter prompts instead of creating', c2);
    // Switch back to invite with the ghost button; edit half the code; Enter must still not create.
    await p2.click('[data-action="use-invite"]');
    ok((await p2.locator('[data-field="code"]').inputValue()) === 'K7M2QX' && (await intentOf(p2)) === 'join', '使用邀请码 restores the invite code and join intent');
    await p2.fill('[data-field="code"]', 'K7M2');
    await p2.focus('[data-field="name"]');
    await p2.press('[data-field="name"]', 'Enter');
    await p2.waitForTimeout(250);
    c2 = await callsOf(p2);
    ok(c2.create === 0 && c2.join === 0 && (await errorOf(p2)) === '请输入六位房间码', 'after restoring the invite, half-edited code still prompts instead of creating', c2);
    await p2.fill('[data-field="code"]', 'K7M2QX');
    await p2.focus('[data-field="name"]');
    await p2.press('[data-field="name"]', 'Enter');
    await p2.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c2 = await callsOf(p2);
    ok(c2.join === 1 && c2.create === 0, 'completed restored invite code joins the room', c2);
    await ctx2.close();
  }

  // ---- B7: Real Chromium IME composition via CDP (not synthetic DOM events).
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(150);
    await spyController(page);
    const cdp = await ctx.newCDPSession(page);
    await page.focus('[data-field="name"]');
    await cdp.send('Input.imeSetComposition', { text: 'xinghe', selectionStart: 6, selectionEnd: 6 });
    await page.waitForTimeout(70);
    // Enter while the real IME composition is active: Chromium sends keydown Enter with isComposing=true.
    await page.keyboard.press('Enter');
    await page.waitForTimeout(220);
    let c = await callsOf(page);
    ok(c.join === 0 && c.create === 0 && (await phaseOf(page)) === 'entry', 'real IME composition + Enter (Chromium CDP) does not submit the invite form', c);
    // Commit a Chinese candidate, then press Enter again: this one must join.
    await cdp.send('Input.insertText', { text: '星河旅人' });
    await page.waitForTimeout(80);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    c = await callsOf(page);
    ok(c.join === 1 && c.create === 0 && c.codes[0] === 'K7M2QX' && (await text(page, '.mp-member.is-self .mp-member-name-text')) === '星河旅人', 'after committing the IME candidate, the next Enter joins with the Chinese nickname', c);
    await ctx.close();
  }

  // ---- B8: Blur cancels a stuck composition flag (focus leaves the form without compositionend).
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(150);
    await spyController(page);
    await page.focus('[data-field="name"]');
    await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.value = '星河';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: '星河', isComposing: true }));
    });
    // Composition is interrupted by moving focus to the color button (no compositionend fired by the test).
    await page.click('.mp-color[data-color="mint"]');
    await page.waitForTimeout(60);
    await page.focus('[data-field="name"]');
    await page.press('[data-field="name"]', 'Enter');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'lobby', null, { timeout: 3000 });
    const c = await callsOf(page);
    ok(c.join === 1 && c.create === 0, 'leaving a composing input resets composition state so a later Enter still joins', c);
    await ctx.close();
  }
}

// ===========================================================================
// C. Host: create, colour, copy invite, AI fill resets ready
// ===========================================================================
async function hostCreateFlow() {
  console.log('\n[C] host create room / colour / copy / AI fill (desktop 1440x900)');
  const context = await newContext({ width: 1440, height: 900 });
  const page = await openHarness(context, '');
  await page.waitForTimeout(200);
  const entry = await page.evaluate(() => ({
    title: document.querySelector('.mp-title')?.textContent.trim(),
    create: Boolean(document.querySelector('[data-action="create"]')),
    join: Boolean(document.querySelector('[data-action="join"]')),
    inviteMode: Boolean(document.querySelector('.mp-entry.is-invite')),
    color: document.querySelector('.mp-color.is-selected')?.dataset.color,
    code: document.querySelector('[data-field="code"]')?.value,
  }));
  ok(entry.title === '一起吞噬' && entry.create && entry.join && !entry.inviteMode, 'normal entry offers create + join without invite banner', entry);
  ok(entry.color === 'pink' && entry.code === '', 'normal entry starts with default colour and empty code');

  // Whitespace nickname rejected on create.
  await page.fill('[data-field="name"]', '  \u3000 ');
  await page.click('[data-action="create"]');
  await page.waitForTimeout(60);
  ok((await phaseOf(page)) === 'entry' && (await text(page, '[data-error]')) === '先给自己起个昵称', 'create rejects blank nickname');

  // Colour change is optional and persists into the room.
  await page.fill('[data-field="name"]', '小桃');
  await page.click('.mp-color[data-color="mint"]');
  await page.waitForTimeout(60);
  ok((await page.locator('.mp-color.is-selected').getAttribute('data-color')) === 'mint', 'colour can be changed before creating');
  await page.click('[data-action="create"]');
  await waitPhase(page, 'lobby');
  assertNoOverflow(await layoutReport(page), 'lobby-host-desktop');
  const host = await page.evaluate(() => {
    const self = document.querySelector('.mp-member.is-self');
    return {
      code: document.querySelector('[data-room-code]')?.textContent,
      members: document.querySelectorAll('.mp-member').length,
      emptySeats: document.querySelectorAll('.mp-seat-empty').length,
      selfHost: Boolean(self?.querySelector('.mp-tag-host')),
      selfName: self?.querySelector('.mp-member-name-text')?.textContent,
      aiChecked: document.querySelector('[data-action="toggle-ai"]')?.getAttribute('aria-checked'),
      aiDisabled: document.querySelector('[data-action="toggle-ai"]')?.disabled,
      gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
      startDisabled: document.querySelector('[data-action="start"]')?.disabled,
      readyText: document.querySelector('[data-action="ready"]')?.textContent.trim(),
    };
  });
  ok(host.code === 'K7M2QX' && host.members === 2 && host.emptySeats === 6, 'new room shows 2 members + 6 empty seats (max 8)', host);
  ok(host.selfHost && host.selfName === '小桃' && host.aiChecked === 'false' && host.aiDisabled === false, 'creator is host with an editable AI toggle defaulting off', host);
  ok(host.gate === '还有 1 名玩家未准备' && host.startDisabled && host.readyText === '准备', 'host cannot start before everyone is ready', host);

  // Clipboard copy: room code and invite link.
  await page.click('[data-action="copy-link"]');
  await page.waitForTimeout(80);
  const linkCopied = await page.evaluate(() => navigator.clipboard.readText());
  ok(linkCopied === `${HARNESS}?room=K7M2QX`, 'copy invite link writes a direct join URL', linkCopied);
  ok((await text(page, '[data-action="copy-link"]')).includes('已复制邀请链接'), 'copy invite link shows confirmation');
  await page.click('[data-action="copy-code"]');
  await page.waitForTimeout(80);
  const codeCopied = await page.evaluate(() => navigator.clipboard.readText());
  ok(codeCopied === 'K7M2QX' && (await text(page, '[data-action="copy-code"]')).includes('已复制'), 'room code can be copied too');

  await page.waitForTimeout(1700);
  ok((await text(page, '[data-action="copy-link"]')).includes('复制邀请链接'), 'copy confirmation resets');

  // Ready then AI toggle resets ready states (docs rule).
  await page.click('[data-action="ready"]');
  await page.waitForTimeout(60);
  const readyState = await page.evaluate(() => ({
    gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
    startDisabled: document.querySelector('[data-action="start"]')?.disabled,
    readyText: document.querySelector('[data-action="ready"]')?.textContent.trim(),
  }));
  ok(readyState.gate === '全员就绪，可以开局' && readyState.startDisabled === false && readyState.readyText.includes('取消准备'), 'host ready enables start when all humans are ready', readyState);
  await page.click('[data-action="toggle-ai"]');
  await page.waitForTimeout(80);
  const afterAi = await page.evaluate(() => ({
    aiChecked: document.querySelector('[data-action="toggle-ai"]')?.getAttribute('aria-checked'),
    aiGhost: document.querySelector('.mp-seat-ai')?.textContent.trim(),
    gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
    startDisabled: document.querySelector('[data-action="start"]')?.disabled,
    readyChips: [...document.querySelectorAll('.mp-member .mp-ready')].map((r) => r.textContent.trim()),
    readyText: document.querySelector('[data-action="ready"]')?.textContent.trim(),
  }));
  ok(afterAi.aiChecked === 'true' && afterAi.aiGhost.includes('AI 补位至 8 席'), 'AI fill shows a pending 8-seat note without faking AI members', afterAi);
  ok(afterAi.gate === '还有 2 名玩家未准备' && afterAi.startDisabled && afterAi.readyChips.every((c) => c === '未准备') && afterAi.readyText === '准备', 'toggling AI fill resets every ready state', afterAi);
  await screenshot(page, 'lobby-host-desktop.png');

  // The fake "friend" cannot really be controlled; host leaves cleanly.
  await page.click('[data-action="leave"]');
  await page.waitForTimeout(80);
  ok((await phaseOf(page)) === 'entry', 'host leaving returns to entry');
  assertNoPageErrors(page, 'host create flow');
  await context.close();
}

// ===========================================================================
// D. Host start → 3s countdown (server/fixture driven) → playing hides lobby
// ===========================================================================
async function countdownFlow() {
  console.log('\n[D] host start → 3 second countdown → playing');
  const context = await newContext({ width: 1440, height: 900 });
  const page = await openHarness(context, '?scenario=lobby-ready');
  await page.waitForTimeout(200);
  const pre = await page.evaluate(() => ({
    gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
    disabled: document.querySelector('[data-action="start"]')?.disabled,
  }));
  ok(pre.gate === '全员就绪，可以开局' && pre.disabled === false, 'start enabled for ready host', pre);
  await page.click('[data-action="start"]');
  await page.waitForTimeout(160);
  const cd = await page.evaluate(() => ({
    phase: window.__lobbyHarness.controller.getViewState().phase,
    num: document.querySelector('[data-count-num]')?.textContent,
    title: document.querySelector('[data-count-title]')?.textContent,
    eyebrow: document.querySelector('.mp-countdown .mp-eyebrow')?.textContent,
    avatars: document.querySelectorAll('.mp-count-avatars .mp-hole').length,
    hasRoomControls: Boolean(document.querySelector('.mp-room')),
  }));
  ok(cd.phase === 'countdown' && cd.eyebrow.includes('K7M2QX') && !cd.hasRoomControls, 'start enters the dedicated countdown screen', cd);
  ok(['3', '2'].includes(cd.num) && cd.title === '准备开战' && cd.avatars === 4, 'countdown shows the ring number and locked seats', cd);
  await page.waitForTimeout(260); // let the panel enter animation settle before the screenshot
  assertNoOverflow(await layoutReport(page), 'countdown-desktop');
  await screenshot(page, 'countdown-desktop.png');
  const firstNum = cd.num;
  await page.waitForTimeout(1150);
  const secondNum = await text(page, '[data-count-num]');
  ok(secondNum !== firstNum, 'countdown number ticks down', { firstNum, secondNum });
  await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'playing', null, { timeout: 4000 });
  await page.waitForTimeout(120);
  const playing = await page.evaluate(() => {
    const root = document.querySelector('.mp-lobby');
    return {
      hidden: root.classList.contains('is-hidden'),
      hasPanel: Boolean(document.querySelector('.mp-panel')),
      hasReconnect: Boolean(document.querySelector('.mp-reconnect')),
    };
  });
  ok(playing.hidden && !playing.hasPanel && !playing.hasReconnect, 'lobby hides completely once the server starts the round', playing);
  assertNoPageErrors(page, 'countdown flow');
  await context.close();
}

// ===========================================================================
// E/F. Result: ties, champion logic, stats, rematch
// ===========================================================================
async function resultFlows() {
  console.log('\n[E] tied ranking & rematch (desktop 1440x900)');
  const context = await newContext({ width: 1440, height: 900 });
  const page = await openHarness(context, '?scenario=result-tie');
  await page.waitForTimeout(200);
  const res = await page.evaluate(() => ({
    title: document.querySelector('[data-result-title]')?.textContent,
    sub: document.querySelector('[data-result-sub]')?.textContent,
    headers: [...document.querySelectorAll('.mp-res-head span')].map((s) => s.textContent.trim()),
    rows: [...document.querySelectorAll('.mp-res-body .mp-res-row')].map((r) => ({
      hole: r.dataset.resultHole,
      rank: Number(r.dataset.rank),
      champion: r.classList.contains('is-champion'),
      tied: r.classList.contains('is-tied'),
      self: r.classList.contains('is-self'),
      cells: [...r.children].map((c) => c.textContent.trim()),
    })),
    rematchDisabled: document.querySelector('[data-action="rematch"]')?.disabled,
  }));
  ok(res.title === '并列冠军！' && res.sub.includes('2 人并列冠军'), 'tied top score shows co-champions', res);
  ok(res.headers.join(',') === '名次,玩家,总分,吞楼,吞对手', 'result table labels all four stat columns', res.headers);
  ok(res.rows.map((r) => r.rank).join(',') === '1,1,3,4,5,6', 'tied players share rank 1 and the next rank skips to 3', res.rows.map((r) => r.rank));
  ok(res.rows.filter((r) => r.champion).length === 2 && res.rows.filter((r) => r.champion).every((r) => r.rank === 1), 'all top scorers are champions, no hidden tie-breaker', res.rows);
  const selfRow = res.rows.find((r) => r.self);
  ok(selfRow?.champion && selfRow.cells[1].includes('星河旅人') && selfRow.cells[1].includes('你'), 'local player row is marked and highlighted', selfRow);
  ok(selfRow?.cells[2] === '3,280' && selfRow?.cells[3] === '12' && selfRow?.cells[4] === '2', 'score, buildings eaten and rivals eaten come from final stats', selfRow?.cells);
  ok(res.rows.some((r) => r.cells[1].includes('AI') && r.cells[1].includes('桃桃')), 'AI seats keep their AI badge in results');
  ok(res.rematchDisabled === false, '再来一局 is available');
  assertNoOverflow(await layoutReport(page), 'result-tie-desktop');
  await screenshot(page, 'result-tie-desktop.png');

  await page.click('[data-action="rematch"]');
  await page.waitForTimeout(80);
  const pending = await page.evaluate(() => ({
    disabled: document.querySelector('[data-action="rematch"]')?.disabled,
    label: document.querySelector('[data-action="rematch"]')?.textContent.trim(),
  }));
  ok(pending.disabled && pending.label.includes('已准备'), 'rematch click waits for the server (no local fake success)', pending);
  await waitPhase(page, 'lobby', 3000);
  const next = await page.evaluate(() => ({
    code: document.querySelector('[data-room-code]')?.textContent,
    eyebrow: document.querySelector('.mp-room .mp-eyebrow')?.textContent.trim(),
    notice: document.querySelector('.mp-notice')?.textContent.trim(),
    selfReady: document.querySelector('.mp-member.is-self .mp-ready')?.textContent.trim(),
    selfReadyBtn: document.querySelector('[data-action="ready"]')?.textContent.trim(),
    gate: document.querySelector('[data-start-gate]')?.textContent.trim(),
    startDisabled: document.querySelector('[data-action="start"]')?.disabled,
  }));
  ok(next.code === 'K7M2QX' && next.eyebrow.includes('第 2 局'), 'rematch keeps the room code and advances the round number', next);
  ok(next.selfReady === '已准备' && next.selfReadyBtn.includes('取消准备') && next.startDisabled, 'rematch returns to the room lobby ready again, waiting for all players', next);
  await screenshot(page, 'lobby-rematch-desktop.png');

  console.log('\n[F] non-champion result (desktop 1440x900)');
  const ctx2 = await newContext({ width: 1440, height: 900 });
  const p2 = await openHarness(ctx2, '?scenario=result-lose');
  await p2.waitForTimeout(150);
  const lose = await p2.evaluate(() => ({
    title: document.querySelector('[data-result-title]')?.textContent,
    sub: document.querySelector('[data-result-sub]')?.textContent,
    champions: document.querySelectorAll('.mp-res-body .mp-res-row.is-champion').length,
    selfRank: document.querySelector('.mp-res-body .mp-res-row.is-self')?.dataset.rank,
    selfChampion: document.querySelector('.mp-res-body .mp-res-row.is-self')?.classList.contains('is-champion'),
  }));
  ok(lose.title === '第 3 名' && lose.champions === 1 && lose.selfRank === '3' && !lose.selfChampion, 'non-champion sees own rank and a single champion row', lose);
  assertNoOverflow(await layoutReport(p2), 'result-lose-desktop');
  assertNoPageErrors(page, 'result flow');
  await context.close();
  await ctx2.close();
}

// ===========================================================================
// G. Reconnect overlay
// ===========================================================================
async function reconnectFlow() {
  console.log('\n[G] reconnect overlay');
  const context = await newContext({ width: 1440, height: 900 });
  const page = await openHarness(context, '?scenario=reconnecting');
  await page.waitForTimeout(200);
  const rec = await page.evaluate(() => ({
    title: document.querySelector('.mp-reconnect-title')?.textContent.trim(),
    sub: document.querySelector('.mp-reconnect-sub')?.textContent.trim(),
    left: document.querySelector('[data-reconnect-left]')?.textContent,
    roomBehind: Boolean(document.querySelector('.mp-room')),
  }));
  ok(rec.title === '连接断开，正在重连…' && rec.sub.includes('第 2 次尝试') && rec.roomBehind, 'reconnect overlay sits above the room without dropping it', rec);
  ok(Number(rec.left) >= 9 && Number(rec.left) <= 12, 'reconnect countdown reflects the 15s seat window', rec.left);
  const first = rec.left;
  await page.waitForTimeout(1150);
  const second = await text(page, '[data-reconnect-left]');
  ok(Number(second) < Number(first), 'reconnect remaining seconds count down', { first, second });
  await screenshot(page, 'reconnect-desktop.png');
  await page.click('[data-action="reconnect-now"]');
  await page.waitForTimeout(80);
  ok((await text(page, '.mp-reconnect-sub')).includes('第 3 次尝试'), '立即重连 retries immediately');
  await page.click('.mp-reconnect [data-action="leave"]');
  await page.waitForTimeout(80);
  const afterAbandon = await page.evaluate(() => ({
    phase: window.__lobbyHarness.controller.getViewState().phase,
    room: Boolean(document.querySelector('.mp-room')),
    hasEntry: Boolean(document.querySelector('.mp-entry')),
  }));
  ok(afterAbandon.phase === 'entry' && !afterAbandon.room && afterAbandon.hasEntry, '放弃重连 returns to the entry form', afterAbandon);
  await context.close();

  const ctx2 = await newContext({ width: 1440, height: 900 });
  const p2 = await openHarness(ctx2, '?scenario=playing-reconnect');
  await p2.waitForTimeout(180);
  const ghost = await p2.evaluate(() => {
    const root = document.querySelector('.mp-lobby');
    return {
      phase: window.__lobbyHarness.controller.getViewState().phase,
      ghost: root.classList.contains('is-ghost'),
      hidden: root.classList.contains('is-hidden'),
      panel: Boolean(document.querySelector('.mp-panel')),
      overlay: Boolean(document.querySelector('.mp-reconnect')),
    };
  });
  ok(ghost.phase === 'playing' && ghost.ghost && !ghost.hidden && !ghost.panel && ghost.overlay, 'mid-game reconnect shows only the overlay above the HUD', ghost);
  assertNoPageErrors(page, 'reconnect flow');
  await ctx2.close();
}

// ===========================================================================
// H. Mobile portrait
// ===========================================================================
async function mobilePortraitFlows() {
  console.log('\n[H] mobile portrait 375x667');
  const viewport = { width: 375, height: 667 };
  const context = await newContext(viewport);
  const page = await openHarness(context, '?room=K7M2QX', viewport);
  await page.waitForTimeout(220);
  assertNoOverflow(await layoutReport(page), 'entry-invite-mobile');
  const entryRep = await layoutReport(page);
  const joinBtn = entryRep.buttons.find((b) => b.action === 'join');
  ok(joinBtn && joinBtn.h >= 44, 'mobile join button has a comfortable touch target', joinBtn);
  ok(entryRep.panel && entryRep.panel.height <= viewport.height, 'invite form fits the phone viewport without scrolling', entryRep.panel);
  await screenshot(page, 'entry-invite-mobile.png');

  await page.fill('[data-field="name"]', '星河旅人');
  await page.press('[data-field="name"]', 'Enter');
  await waitPhase(page, 'lobby');
  await page.waitForTimeout(80);
  const mob = await page.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height };
    };
    return {
      ready: r('[data-action="ready"]'),
      gate: r('[data-start-gate]'),
      header: r('.mp-room-head'),
      scrollH: document.querySelector('.mp-panel')?.scrollHeight,
      clientH: document.querySelector('.mp-panel')?.clientHeight,
      order: getComputedStyle(document.querySelector('.mp-side')).order,
    };
  });
  ok(mob.ready && mob.ready.bottom <= viewport.height && mob.gate && mob.gate.bottom <= viewport.height, 'mobile guest sees gate + ready button without scrolling', mob);
  ok(mob.ready && mob.ready.height >= 42, 'mobile ready button is a comfortable touch target', mob.ready);
  assertNoOverflow(await layoutReport(page), 'lobby-guest-mobile');
  await screenshot(page, 'lobby-guest-mobile.png');
  await context.close();

  const ctxFull = await newContext(viewport);
  const pFull = await openHarness(ctxFull, '?scenario=lobby-full', viewport);
  await pFull.waitForTimeout(220);
  const full = await pFull.evaluate(() => ({
    members: document.querySelectorAll('.mp-member').length,
    aiTags: document.querySelectorAll('.mp-member .mp-tag-ai').length,
    emptySeats: document.querySelectorAll('.mp-seat-empty').length,
    startRect: (() => {
      const b = document.querySelector('[data-action="start"]')?.getBoundingClientRect();
      return b ? { bottom: b.bottom, top: b.top } : null;
    })(),
    names: [...document.querySelectorAll('.mp-member-name-text')].map((n) => n.textContent),
  }));
  ok(full.members === 8 && full.emptySeats === 0 && full.aiTags === 1, 'full room lists 8 seats including AI badge', full);
  ok(full.names.filter((n) => n === '星河旅人').length === 2, 'duplicate nicknames render as separate seats in a full room', full.names);
  ok(full.startRect && full.startRect.bottom <= viewport.height, 'host start button is visible above the fold on a full mobile room', full.startRect);
  assertNoOverflow(await layoutReport(pFull), 'lobby-full-mobile');
  await screenshot(pFull, 'lobby-full-mobile.png');
  await ctxFull.close();

  const ctxTie = await newContext(viewport);
  const pTie = await openHarness(ctxTie, '?scenario=result-tie', viewport);
  await pTie.waitForTimeout(220);
  assertNoOverflow(await layoutReport(pTie), 'result-tie-mobile');
  const tieMob = await pTie.evaluate(() => {
    const rows = [...document.querySelectorAll('.mp-res-body .mp-res-row')];
    const overflow = rows.some((row) => {
      const cellOverflow = [...row.children].some((c) => c.scrollWidth > c.clientWidth + 1 && !c.classList.contains('mp-res-name'));
      const b = row.getBoundingClientRect();
      return cellOverflow || b.right > window.innerWidth + 1 || b.left < -1;
    });
    const actions = [...document.querySelectorAll('.mp-result-actions .mp-btn')].map((b) => {
      const r = b.getBoundingClientRect();
      return { h: r.height, w: r.width, text: b.textContent.trim() };
    });
    return { rows: rows.length, overflow, actions };
  });
  ok(tieMob.rows === 6 && !tieMob.overflow, 'mobile result rows fit without clipping', tieMob);
  ok(tieMob.actions.length === 2 && tieMob.actions.every((a) => a.h >= 42), 'mobile result actions are tappable', tieMob.actions);
  await pTie.click('[data-action="rematch"]');
  await waitPhase(pTie, 'lobby', 3000);
  assertNoOverflow(await layoutReport(pTie), 'lobby-rematch-mobile');
  await screenshot(pTie, 'result-tie-mobile.png');
  assertNoPageErrors(page, 'mobile portrait flow');
  await ctxTie.close();
}

// ===========================================================================
// I. Mobile landscape
// ===========================================================================
async function landscapeFlows() {
  console.log('\n[I] mobile landscape 844x390');
  const viewport = { width: 844, height: 390 };
  const context = await newContext(viewport);
  const page = await openHarness(context, '?room=K7M2QX', viewport);
  await page.waitForTimeout(220);
  assertNoOverflow(await layoutReport(page), 'entry-invite-landscape');
  const rep = await layoutReport(page);
  ok(rep.panel && rep.panel.height <= viewport.height, 'landscape invite form fits without vertical clipping', rep.panel);
  const important = await page.evaluate(() => {
    const sels = ['[data-field="name"]', '[data-field="code"]', '[data-action="join"]'];
    return sels.map((s) => {
      const b = document.querySelector(s).getBoundingClientRect();
      return { s, top: b.top, bottom: b.bottom, left: b.left, right: b.right };
    });
  });
  ok(important.every((e) => e.top >= 0 && e.bottom <= viewport.height && e.left >= 0 && e.right <= viewport.width), 'landscape invite fields and join button are all on screen', important);
  await screenshot(page, 'entry-invite-landscape.png');
  await context.close();

  for (const [scenario, shot] of [
    ['lobby-host', 'lobby-host-landscape.png'],
    ['lobby-full', 'lobby-full-landscape.png'],
    ['result-tie', 'result-tie-landscape.png'],
    ['countdown', 'countdown-landscape.png'],
  ]) {
    const ctx = await newContext(viewport);
    const p = await openHarness(ctx, `?scenario=${scenario}`, viewport);
    await p.waitForTimeout(220);
    const lr = await layoutReport(p);
    assertNoOverflow(lr, scenario + '-landscape');
    ok(lr.panel && lr.panel.height <= viewport.height + 1, `${scenario}: landscape panel fits in 390px height`, lr.panel);
    if (scenario === 'lobby-host') {
      const start = await p.evaluate(() => {
        const b = document.querySelector('[data-action="start"]')?.getBoundingClientRect();
        const ready = document.querySelector('[data-action="ready"]')?.getBoundingClientRect();
        return { start: b ? { top: b.top, bottom: b.bottom } : null, ready: ready ? { top: ready.top, bottom: ready.bottom } : null };
      });
      ok(start.start && start.start.bottom <= viewport.height && start.ready && start.ready.bottom <= viewport.height, 'landscape host sees ready/start buttons on screen', start);
    }
    await screenshot(p, shot);
    await ctx.close();
  }
  const ctxCount = await newContext({ width: 667, height: 375 });
  const pCount = await openHarness(ctxCount, '?scenario=countdown', { width: 667, height: 375 });
  await pCount.waitForTimeout(220);
  const small = await layoutReport(pCount);
  assertNoOverflow(small, 'countdown-landscape-small');
  ok(small.panel && small.panel.height <= 375, 'countdown fits a 667x375 landscape phone', small.panel);
  const ctxEntrySmall = await newContext({ width: 667, height: 375 });
  const pEntrySmall = await openHarness(ctxEntrySmall, '?room=K7M2QX', { width: 667, height: 375 });
  await pEntrySmall.waitForTimeout(220);
  const smallEntry = await layoutReport(pEntrySmall);
  assertNoOverflow(smallEntry, 'entry-invite-landscape-small');
  ok(smallEntry.panel && smallEntry.panel.height <= 375, 'invite form fits a 667x375 landscape phone', smallEntry.panel);
  await screenshot(pEntrySmall, 'entry-invite-landscape-small.png');
  assertNoPageErrors(page, 'landscape flow');
  await ctxCount.close();
  await ctxEntrySmall.close();
}

// ===========================================================================
// J. RTT churn stability: small-viewport 8-seat room, result, countdown,
//    panel scroll preservation, press targets and real state changes
// ===========================================================================
async function emitRtt(page, rttMs) {
  await page.evaluate((value) => {
    const c = window.__lobbyHarness.controller;
    c.state = { ...c.state, rttMs: value };
    c.emit();
  }, rttMs);
}

async function lobbyStabilityFlow() {
  console.log('\n[J] RTT churn stability on small viewports, scrolling, presses, countdown & real changes');
  const small = { width: 360, height: 420 };

  // ---- J1: 8-seat room on a small viewport.
  {
    const ctx = await newContext(small);
    const page = await openHarness(ctx, '?scenario=lobby-full', small);
    await page.waitForTimeout(220);
    assertNoOverflow(await layoutReport(page), 'small-lobby-full');
    const initial = await page.evaluate(() => {
      const panel = document.querySelector('.mp-panel');
      window.__smallPanel = panel;
      window.__memberNode = document.querySelector('.mp-member');
      const max = panel.scrollHeight - panel.clientHeight;
      panel.scrollTop = Math.min(140, Math.max(0, max - 20));
      return {
        members: document.querySelectorAll('.mp-member').length,
        scrollH: panel.scrollHeight,
        clientH: panel.clientHeight,
        scrollTop: panel.scrollTop,
        rttText: document.querySelector('[data-rtt]')?.textContent ?? '',
      };
    });
    ok(initial.members === 8 && initial.scrollH > initial.clientH + 20, 'small viewport 8-seat room needs panel scrolling', initial);
    ok(initial.scrollTop > 0, 'small viewport room panel can be scrolled part-way', initial);
    ok(initial.rttText.includes('58 ms'), 'room footer shows the initial latency', initial.rttText);

    // RTT changes while scrolled: only the latency text changes; scroll & DOM stay.
    await emitRtt(page, 123);
    await page.waitForTimeout(60);
    await emitRtt(page, 234);
    await page.waitForTimeout(80);
    const afterRtt = await page.evaluate(() => {
      const panel = document.querySelector('.mp-panel');
      return {
        samePanel: panel === window.__smallPanel,
        sameMember: document.querySelector('.mp-member') === window.__memberNode,
        scrollTop: panel.scrollTop,
        rttText: document.querySelector('[data-rtt]')?.textContent ?? '',
        connText: document.querySelector('.mp-conn')?.textContent.trim() ?? '',
      };
    });
    ok(afterRtt.samePanel && afterRtt.sameMember, 'RTT-only updates do not rebuild the room DOM', afterRtt);
    ok(afterRtt.scrollTop === initial.scrollTop, 'RTT-only updates keep the room panel scroll position', { before: initial.scrollTop, after: afterRtt.scrollTop });
    ok(afterRtt.rttText.includes('234 ms') && afterRtt.connText.includes('已连接') && afterRtt.connText.includes('延迟 234 ms'), 'RTT-only updates rewrite the latency text node in place', afterRtt.connText);

    // Real member changes still render, and preserve the panel scroll.
    await page.evaluate(() => {
      const c = window.__lobbyHarness.controller;
      const room = c.state.room;
      c.state = {
        ...c.state,
        room: {
          ...room,
          aiFill: false,
          members: room.members
            .filter((m) => m.playerId !== 'p7')
            .map((m) => (m.playerId === 'p2' ? { ...m, ready: false, name: '😀😀😀😀😀😀' } : m)),
        },
      };
      c.emit();
    });
    await page.waitForTimeout(90);
    const afterMembers = await page.evaluate(() => {
      const panel = document.querySelector('.mp-panel');
      const p2 = document.querySelector('[data-member="p2"]');
      return {
        members: document.querySelectorAll('.mp-member').length,
        emptySeats: document.querySelectorAll('.mp-seat-empty').length,
        p2Name: p2?.querySelector('.mp-member-name-text')?.textContent ?? '',
        p2Status: p2?.querySelector('.mp-ready')?.textContent.trim() ?? '',
        scrollTop: panel.scrollTop,
        rttText: document.querySelector('[data-rtt]')?.textContent ?? '',
      };
    });
    ok(afterMembers.members === 7 && afterMembers.emptySeats === 1, 'real member removal still re-renders the seat list', afterMembers);
    ok(afterMembers.p2Name === '😀😀😀😀😀😀' && afterMembers.p2Status === '未准备', 'real member name/ready changes still update the UI', afterMembers);
    ok(afterMembers.scrollTop === initial.scrollTop, 'necessary room re-render preserves panel scroll', { before: initial.scrollTop, after: afterMembers.scrollTop });
    ok(afterMembers.rttText.includes('234 ms'), 'real re-render keeps the current latency label', afterMembers.rttText);

    // RTT churn after a real re-render also leaves the new DOM/scroll untouched.
    await page.evaluate(() => {
      window.__smallPanel = document.querySelector('.mp-panel');
      window.__readyBtn = document.querySelector('[data-action="ready"]');
    });
    await emitRtt(page, 345);
    await page.waitForTimeout(60);
    const afterSecondRtt = await page.evaluate(() => ({
      samePanel: document.querySelector('.mp-panel') === window.__smallPanel,
      sameBtn: document.querySelector('[data-action="ready"]') === window.__readyBtn,
      scrollTop: document.querySelector('.mp-panel').scrollTop,
      rttText: document.querySelector('[data-rtt]')?.textContent ?? '',
    }));
    ok(afterSecondRtt.samePanel && afterSecondRtt.sameBtn && afterSecondRtt.scrollTop === initial.scrollTop, 'later RTT ticks patch only latency and keep scroll', afterSecondRtt);
    ok(afterSecondRtt.rttText.includes('345 ms'), 'later RTT ticks update the latency label', afterSecondRtt.rttText);

    // Press and hold the ready button across an RTT update: click still fires.
    await page.locator('[data-action="ready"]').scrollIntoViewIfNeeded();
    const pressScroll = await page.evaluate(() => document.querySelector('.mp-panel').scrollTop);
    const box = await page.locator('[data-action="ready"]').boundingBox();
    ok(Boolean(box && box.width > 0 && box.height > 0), 'ready button has a clickable box on the small viewport', box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.evaluate(() => {
      window.__pressedBtn = document.querySelector('[data-action="ready"]');
    });
    await page.waitForTimeout(50);
    await emitRtt(page, 456);
    await page.waitForTimeout(80);
    const held = await page.evaluate(() => ({
      sameBtn: document.querySelector('[data-action="ready"]') === window.__pressedBtn,
      connected: window.__pressedBtn?.isConnected === true,
      scrollTop: document.querySelector('.mp-panel').scrollTop,
      rttText: document.querySelector('[data-rtt]')?.textContent ?? '',
    }));
    ok(held.sameBtn && held.connected && held.scrollTop === pressScroll, 'pressing a button survives an RTT update without DOM replacement', { ...held, pressScroll });
    ok(held.rttText.includes('456 ms'), 'latency updates while the button is held down', held.rttText);
    await page.mouse.up();
    await page.waitForTimeout(100);
    const clicked = await page.evaluate(() => ({
      readyText: document.querySelector('[data-action="ready"]')?.textContent.trim() ?? '',
      selfStatus: document.querySelector('.mp-member.is-self .mp-ready')?.textContent.trim() ?? '',
      scrollTop: document.querySelector('.mp-panel').scrollTop,
    }));
    ok(clicked.readyText === '准备' && clicked.selfStatus === '未准备', 'button pressed across RTT changes still receives the click', clicked);
    ok(clicked.scrollTop === pressScroll, 'ready state re-render preserves the panel scroll while pressed', { pressScroll, after: clicked.scrollTop });
    assertNoOverflow(await layoutReport(page), 'small-lobby-full-after-rtt');
    assertNoPageErrors(page, 'small lobby RTT stability');
    await ctx.close();
  }

  // ---- J2: result screen on a small viewport.
  {
    const ctx = await newContext(small);
    const page = await openHarness(ctx, '?scenario=result-tie', small);
    await page.waitForTimeout(220);
    assertNoOverflow(await layoutReport(page), 'small-result-tie');
    const initial = await page.evaluate(() => {
      const panel = document.querySelector('.mp-panel');
      panel.scrollTop = panel.scrollHeight - panel.clientHeight;
      window.__resultPanel = panel;
      window.__rematchNode = document.querySelector('[data-action="rematch"]');
      return {
        rows: document.querySelectorAll('.mp-res-body .mp-res-row').length,
        scrollH: panel.scrollHeight,
        clientH: panel.clientHeight,
        scrollTop: panel.scrollTop,
      };
    });
    ok(initial.rows === 6 && initial.scrollH > initial.clientH + 20, 'small viewport result needs panel scrolling', initial);
    ok(initial.scrollTop > 0, 'small viewport result panel scrolls to the actions', initial.scrollTop);

    await emitRtt(page, 111);
    await page.waitForTimeout(50);
    await emitRtt(page, 222);
    await page.waitForTimeout(70);
    const afterRtt = await page.evaluate(() => ({
      samePanel: document.querySelector('.mp-panel') === window.__resultPanel,
      sameBtn: document.querySelector('[data-action="rematch"]') === window.__rematchNode,
      scrollTop: document.querySelector('.mp-panel').scrollTop,
      latencyNodes: document.querySelectorAll('[data-rtt]').length,
      title: document.querySelector('[data-result-title]')?.textContent ?? '',
    }));
    ok(afterRtt.samePanel && afterRtt.sameBtn && afterRtt.latencyNodes === 0, 'RTT changes do not rebuild the result screen', afterRtt);
    ok(afterRtt.scrollTop === initial.scrollTop, 'RTT changes keep the result scroll position', { before: initial.scrollTop, after: afterRtt.scrollTop });
    ok(afterRtt.title === '并列冠军！', 'result content remains intact across RTT changes', afterRtt.title);

    // Press rematch across an RTT update: click fires, pending state renders, scroll stays.
    await page.locator('[data-action="rematch"]').scrollIntoViewIfNeeded();
    const pressScroll = await page.evaluate(() => document.querySelector('.mp-panel').scrollTop);
    const box = await page.locator('[data-action="rematch"]').boundingBox();
    ok(Boolean(box && box.width > 0 && box.height > 0), 'rematch button has a clickable box on the small viewport', box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.evaluate(() => {
      window.__pressedRematch = document.querySelector('[data-action="rematch"]');
    });
    await page.waitForTimeout(50);
    await emitRtt(page, 333);
    await page.waitForTimeout(70);
    const held = await page.evaluate(() => ({
      sameBtn: document.querySelector('[data-action="rematch"]') === window.__pressedRematch,
      connected: window.__pressedRematch?.isConnected === true,
      scrollTop: document.querySelector('.mp-panel').scrollTop,
    }));
    ok(held.sameBtn && held.connected && held.scrollTop === pressScroll, 'rematch press survives an RTT update', { ...held, pressScroll });
    await page.mouse.up();
    await page.waitForTimeout(90);
    const clicked = await page.evaluate(() => ({
      disabled: document.querySelector('[data-action="rematch"]')?.disabled === true,
      label: document.querySelector('[data-action="rematch"]')?.textContent.trim() ?? '',
      scrollTop: document.querySelector('.mp-panel').scrollTop,
      stillResult: Boolean(document.querySelector('.mp-result')),
    }));
    ok(clicked.disabled && clicked.label.includes('已准备') && clicked.stillResult, 'rematch click during RTT churn reaches the controller and updates', clicked);
    ok(clicked.scrollTop === pressScroll, 'result pending re-render preserves the panel scroll', { pressScroll, after: clicked.scrollTop });
    assertNoOverflow(await layoutReport(page), 'small-result-after-rtt');
    assertNoPageErrors(page, 'small result RTT stability');
    await ctx.close();
  }

  // ---- J3: countdown keeps its DOM, tick and number animation across RTT updates.
  {
    const ctx = await newContext({ width: 640, height: 480 });
    const page = await openHarness(ctx, '?scenario=lobby-ready');
    await page.waitForTimeout(140);
    await page.click('[data-action="start"]');
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'countdown', null, { timeout: 3000 });
    const startedAt = Date.now();
    await page.waitForTimeout(120);
    await page.evaluate(() => {
      window.__countPanel = document.querySelector('.mp-panel');
      window.__countNum = document.querySelector('[data-count-num]');
      window.__countTitle = document.querySelector('[data-count-title]');
      window.__countPops = 0;
      window.__countNum?.addEventListener('animationstart', (event) => {
        if (event.animationName === 'mp-count-pop') window.__countPops += 1;
      });
    });
    const firstNum = await text(page, '[data-count-num]');
    await page.evaluate(() => {
      window.__countPops = 0;
    });
    for (const rtt of [110, 220, 330, 440, 550]) {
      await emitRtt(page, rtt);
      await page.waitForTimeout(70);
    }
    const during = await page.evaluate(() => ({
      samePanel: document.querySelector('.mp-panel') === window.__countPanel,
      sameNum: document.querySelector('[data-count-num]') === window.__countNum,
      sameTitle: document.querySelector('[data-count-title]') === window.__countTitle,
      pops: window.__countPops,
      phase: window.__lobbyHarness.controller.getViewState().phase,
      error: document.querySelector('[data-error]')?.textContent.trim() ?? '',
    }));
    ok(during.samePanel && during.sameNum && during.sameTitle, 'RTT updates do not rebuild the countdown DOM', during);
    ok(during.pops === 0, 'RTT updates do not restart the countdown number pop animation', during);
    ok(during.phase === 'countdown' && during.error === '', 'countdown continues normally during RTT updates', during);
    await emitRtt(page, 660);
    await page.waitForTimeout(1100);
    const secondNum = await text(page, '[data-count-num]');
    ok(secondNum !== firstNum, 'countdown number still ticks down under RTT churn', { firstNum, secondNum });
    await emitRtt(page, 770);
    await page.waitForFunction(() => window.__lobbyHarness.controller.getViewState().phase === 'playing', null, { timeout: 4500 });
    const elapsed = Date.now() - startedAt;
    ok(elapsed >= 2500 && elapsed < 4400, 'countdown reaches playing on schedule despite RTT updates', elapsed);
    assertNoPageErrors(page, 'countdown RTT stability');
    await ctx.close();
  }
}

// ===========================================================================
// K. Nickname truncation: 12 Unicode code points, grapheme-safe emoji,
//    typing/paste/profile/IME consistency
// ===========================================================================
async function nicknameTruncationFlow() {
  console.log('\n[K] nickname 12-code-point emoji/grapheme truncation, paste, profile, IME');
  const emoji = '😀';
  const family = '👨‍👩‍👧‍👦';
  const isLone = (s) => Array.from(s).some((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp >= 0xd800 && cp <= 0xdfff;
  });

  // ---- K1: model helper.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '');
    const model = await page.evaluate(async ({ emoji, family }) => {
      const mod = await import('/client/lobby/model.ts');
      const truncate = mod.truncateNickname;
      const cp = (s) => Array.from(s).length;
      const lone = (s) => Array.from(s).some((ch) => {
        const n = ch.codePointAt(0) ?? 0;
        return n >= 0xd800 && n <= 0xdfff;
      });
      return {
        hasSegmenter: typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function',
        max: mod.NAME_MAX_LENGTH,
        ascii: truncate('a'.repeat(20)),
        chinese: truncate('星'.repeat(13)),
        emoji: { value: truncate(emoji.repeat(13)), cp: cp(truncate(emoji.repeat(13))), lone: lone(truncate(emoji.repeat(13))) },
        family: { value: truncate(family.repeat(3)), cp: cp(truncate(family.repeat(3))), lone: lone(truncate(family.repeat(3))) },
        partialGrapheme: { value: truncate('a'.repeat(11) + family), cp: cp(truncate('a'.repeat(11) + family)) },
        boundarySurrogate: truncate('a'.repeat(11) + emoji),
        boundaryPlusOne: truncate('a'.repeat(11) + emoji + 'b'),
        combining: truncate('e\u0301'.repeat(7)),
        exact: truncate(emoji.repeat(12)),
        empty: truncate(''),
      };
    }, { emoji, family });
    ok(model.max === 12, 'NAME_MAX_LENGTH stays 12 code points');
    ok(model.ascii === 'a'.repeat(12) && model.chinese === '星'.repeat(12), 'truncateNickname limits ASCII and Chinese to 12 code points');
    ok(model.emoji.value === emoji.repeat(12) && model.emoji.cp === 12 && !model.emoji.lone, 'truncateNickname keeps 12 emoji (12 code points, 24 UTF-16 units) without splitting surrogate pairs', model.emoji);
    ok(model.boundarySurrogate === 'a'.repeat(11) + emoji && model.boundaryPlusOne === 'a'.repeat(11) + emoji, 'truncateNickname counts code points, not UTF-16 code units, at a surrogate boundary', { boundarySurrogate: model.boundarySurrogate, boundaryPlusOne: model.boundaryPlusOne });
    ok(model.family.value === family && model.family.cp === 7 && !model.family.lone, 'truncateNickname keeps whole ZWJ family graphemes instead of cutting them', model.family);
    if (model.hasSegmenter) {
      ok(model.partialGrapheme.value === 'a'.repeat(11), 'truncateNickname skips a grapheme that would exceed 12 code points', model.partialGrapheme);
      ok(model.combining === 'e\u0301'.repeat(6), 'truncateNickname keeps 6 combining-mark graphemes (12 code points)', model.combining);
    } else {
      ok(!isLone(model.partialGrapheme.value) && model.partialGrapheme.cp <= 12, 'fallback truncation stays under 12 code points without lone surrogates', model.partialGrapheme);
    }
    ok(model.exact === emoji.repeat(12) && model.empty === '', 'truncateNickname leaves valid nicknames and empty strings unchanged');
    assertNoPageErrors(page, 'model truncation');
    await ctx.close();
  }

  // ---- K2: input has no native maxlength; typing, paste, profile save/load.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '');
    const attrs = await page.evaluate(() => {
      const input = document.querySelector('[data-field="name"]');
      return { hasMaxlength: input.hasAttribute('maxlength'), maxLength: input.maxLength };
    });
    ok(!attrs.hasMaxlength && attrs.maxLength === -1, 'nickname input has no native maxlength that miscounts emoji code units', attrs);

    // Editing in the middle truncates to 12 code points and keeps the caret after the edit.
    await page.fill('[data-field="name"]', 'abcdefghijkl');
    await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      el.focus();
      el.setSelectionRange(6, 6);
    });
    await page.keyboard.type('X');
    const caret = await page.evaluate(() => {
      const el = document.querySelector('[data-field="name"]');
      return { value: el.value, start: el.selectionStart, end: el.selectionEnd };
    });
    ok(caret.value === 'abcdefXghijk' && caret.start === 7 && caret.end === 7, 'typing past 12 code points truncates while preserving the caret', caret);

    // Real clipboard paste of long emoji.
    const longEmoji = emoji.repeat(13);
    const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.fill('[data-field="name"]', '');
    await page.evaluate((text) => navigator.clipboard.writeText(text), longEmoji);
    await page.focus('[data-field="name"]');
    await page.keyboard.press(`${modKey}+V`);
    await page.waitForTimeout(100);
    const pasted = await page.inputValue('[data-field="name"]');
    ok(pasted === emoji.repeat(12) && !isLone(pasted) && Array.from(pasted).length === 12, 'pasting long emoji nickname truncates to 12 emoji (12 code points, 24 UTF-16 units) without lone surrogates', { pasted, cps: Array.from(pasted).length });

    // saveProfile uses the same code-point truncation directly.
    const savedByModel = await page.evaluate(async (value) => {
      const mod = await import('/client/lobby/model.ts');
      mod.saveProfile({ name: value, colorId: 'mint' });
      return JSON.parse(localStorage.getItem(mod.PROFILE_STORAGE_KEY)).name;
    }, longEmoji);
    ok(savedByModel === emoji.repeat(12) && !isLone(savedByModel), 'saveProfile stores the same 12-code-point emoji-safe nickname', savedByModel);

    // Spy on the controller: the UI must submit the same 12-code-point value.
    await page.evaluate(() => {
      const c = window.__lobbyHarness.controller;
      window.__profileCalls = [];
      const original = c.updateProfile.bind(c);
      c.updateProfile = (profile) => {
        window.__profileCalls.push({ name: profile.name, colorId: profile.colorId });
        original(profile);
      };
    });
    await page.click('.mp-color[data-color="mint"]');
    await page.waitForTimeout(80);
    const colorCall = await page.evaluate(() => window.__profileCalls[window.__profileCalls.length - 1]);
    ok(colorCall?.name === emoji.repeat(12), 'profile updates triggered from the lobby pass the emoji-safe 12-code-point nickname', colorCall);

    // Submitting the long emoji nickname passes the same safe name to the controller.
    await page.fill('[data-field="name"]', longEmoji);
    ok((await page.inputValue('[data-field="name"]')) === emoji.repeat(12), 'typing/inserting long emoji into the field truncates live to 12 code points');
    await page.click('[data-action="create"]');
    await waitPhase(page, 'lobby');
    const submitted = await page.evaluate(() => window.__profileCalls[window.__profileCalls.length - 1]);
    const selfName = await text(page, '.mp-member.is-self .mp-member-name-text');
    ok(submitted?.name === emoji.repeat(12) && !isLone(submitted.name), 'create submits the same 12-code-point emoji nickname', submitted);
    ok(selfName.length > 0 && !isLone(selfName) && Array.from(selfName).length <= 12, 'room seat renders the nickname without broken surrogate pairs', { selfName, cps: Array.from(selfName).length });
    assertNoPageErrors(page, 'nickname input and paste');
    await ctx.close();

    // Existing stored profile with a long emoji / grapheme name loads truncated.
    const ctxLoad = await newContext({ width: 1280, height: 800 });
    await ctxLoad.addInitScript((value) => {
      try {
        if (!localStorage.getItem('bh.online.profile.v1')) {
          localStorage.setItem('bh.online.profile.v1', JSON.stringify({ name: value, colorId: 'sky' }));
        }
      } catch {
        // ignore
      }
    }, longEmoji);
    const pLoad = await openHarness(ctxLoad, '');
    const loaded = await pLoad.evaluate(() => ({
      value: document.querySelector('[data-field="name"]')?.value ?? '',
      color: document.querySelector('.mp-color.is-selected')?.dataset.color ?? '',
    }));
    ok(loaded.value === emoji.repeat(12) && !isLone(loaded.value) && loaded.color === 'sky', 'existing profile with long emoji loads with the safe 12-code-point nickname', { ...loaded, cps: Array.from(loaded.value).length });
    // A stored grapheme at the 12-code-point boundary is not cut into a partial ZWJ emoji.
    await pLoad.evaluate((value) => {
      localStorage.setItem('bh.online.profile.v1', JSON.stringify({ name: value, colorId: 'sky' }));
    }, 'a'.repeat(11) + family);
    await pLoad.reload({ waitUntil: 'networkidle' });
    await pLoad.waitForFunction(() => Boolean(window.__lobbyHarness));
    const reloaded = await pLoad.evaluate(() => document.querySelector('[data-field="name"]')?.value ?? '');
    ok(reloaded === 'a'.repeat(11) && !isLone(reloaded), 'existing profile at a grapheme boundary loads without splitting the emoji', reloaded);
    assertNoPageErrors(pLoad, 'profile load truncation');
    await ctxLoad.close();
  }

  // ---- K3: real IME composition + long commit, and compositionend truncation.
  {
    const ctx = await newContext({ width: 1280, height: 800 });
    const page = await openHarness(ctx, '?room=K7M2QX');
    await page.waitForTimeout(150);
    await spyController(page);
    const cdp = await ctx.newCDPSession(page);
    await page.focus('[data-field="name"]');
    await cdp.send('Input.imeSetComposition', { text: 'xinghe', selectionStart: 6, selectionEnd: 6 });
    await page.waitForTimeout(70);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(180);
    let calls = await callsOf(page);
    ok(calls.join === 0 && calls.create === 0 && (await phaseOf(page)) === 'entry', 'real IME composition + Enter still does not submit while composing', calls);
    const longChinese = '星河旅人'.repeat(4); // 16 code points
    await cdp.send('Input.insertText', { text: longChinese });
    await page.waitForTimeout(100);
    const imeValue = await page.inputValue('[data-field="name"]');
    ok(imeValue === '星河旅人'.repeat(3) && Array.from(imeValue).length === 12, 'IME commit longer than 12 code points is truncated to 12', { imeValue, cps: Array.from(imeValue).length });
    await page.keyboard.press('Enter');
    await waitPhase(page, 'lobby');
    calls = await callsOf(page);
    ok(calls.join === 1 && calls.create === 0 && calls.codes[0] === 'K7M2QX', 'Enter after IME commit joins once', calls);
    ok((await text(page, '.mp-member.is-self .mp-member-name-text')) === '星河旅人'.repeat(3), 'IME-committed nickname is submitted truncated');
    assertNoPageErrors(page, 'IME truncation');
    await ctx.close();

    // Synthetic composition: in-progress composition text is not rewritten, then truncated on end.
    const ctxSyn = await newContext({ width: 1280, height: 800 });
    const pSyn = await openHarness(ctxSyn, '');
    await pSyn.focus('[data-field="name"]');
    const synthetic = await pSyn.evaluate((long) => {
      const el = document.querySelector('[data-field="name"]');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.value = long;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: long, isComposing: true }));
      const during = el.value;
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: long }));
      return { during, after: el.value, draft: window.__lobbyHarness.ui.getDraftState().name };
    }, emoji.repeat(13));
    ok(synthetic.during === emoji.repeat(13), 'in-progress IME composition text is left untouched in the input', synthetic.during.length);
    ok(synthetic.after === emoji.repeat(12) && synthetic.draft === emoji.repeat(12) && !isLone(synthetic.after), 'compositionend truncates the committed emoji nickname safely to 12 code points', { after: synthetic.after, cps: Array.from(synthetic.after).length });
    assertNoPageErrors(pSyn, 'synthetic IME truncation');
    await ctxSyn.close();
  }
}
