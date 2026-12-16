// Independent browser check for fun-poll vs toast overlap.
// Uses real CSS from the app on an ephemeral Vite port (never 19246).
// Covers desktop 1280x800, mobile portrait and narrow/short landscape.
// Usage: node tests/fun-poll-toast.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT_DIR = process.env.FUN_POLL_TOAST_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'fun-poll-toast-'));
fs.mkdirSync(SHOT_DIR, { recursive: true });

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

const overlap = (a, b, tol = 0.5) =>
  a.left < b.right - tol && a.right > b.left + tol && a.top < b.bottom - tol && a.bottom > b.top + tol;

const vite = await createServer({
  root: ROOT,
  logLevel: 'silent',
  server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },
});
await vite.listen();
const address = vite.httpServer?.address();
const port = address && typeof address === 'object' ? address.port : 0;
if (!port || port === 19246) {
  await vite.close();
  throw new Error(`invalid ephemeral Vite port: ${port}`);
}
const BASE = `http://127.0.0.1:${port}`;
const URL = `${BASE}/?quality=low`;
console.log(`vite ${BASE} | screenshots ${SHOT_DIR}`);

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-webgl', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox', '--mute-audio'],
});

async function openPage(viewport, opts = {}) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: opts.dpr ?? 1,
    hasTouch: Boolean(opts.hasTouch),
    isMobile: Boolean(opts.isMobile),
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__game?.appPhase), null, { timeout: 25000 });
  await page.evaluate(async () => {
    const g = window.__game;
    for (const old of document.querySelectorAll('.fun-poll')) old.remove();
    g.ui.enterGameplay();
    const mod = await import('/src/game/funPollUI.ts');
    window.__pollActions = [];
    window.__poll = new mod.FunPollUI(document.getElementById('app'), (action) => {
      window.__pollActions.push(action);
      return true;
    });
  });
  await page.evaluate(() => document.fonts.ready);
  await sleep(80);
  return { context, page, errors };
}

const PROMPT_TEXT = '饭都凉了，电子榨菜还没挑好，咋办？';
const CHOICES = ['老派纪录片', '下饭综艺'];
const NEWS_NAME = 'LiveHost';
const NEWS_LINE = '挑电子榨菜挑到饭凉，最后还是打开了老剧。';
const TOAST_TEXT = '进化 · 城市主宰';

async function setScenario(page, kind, withToast, id) {
  await page.evaluate(
    ({ kind, withToast, id, PROMPT_TEXT, CHOICES, NEWS_NAME, NEWS_LINE, TOAST_TEXT }) => {
      const g = window.__game;
      const state =
        kind === 'prompt'
          ? {
              funPrompt: { id, owner: 'p1', prompt: PROMPT_TEXT, choices: CHOICES, untilTick: 200 },
              markers: [],
              candies: [],
            }
          : kind === 'news'
            ? {
                funAnswer: { id, owner: 'p1', name: NEWS_NAME, line: NEWS_LINE, untilTick: 200 },
                markers: [],
                candies: [],
              }
            : undefined;
      window.__poll.update(state, 40);
      if (withToast) g.ui.toast(TOAST_TEXT, 'level', 60000);
      else g.ui.hideToast();
    },
    { kind, withToast, id, PROMPT_TEXT, CHOICES, NEWS_NAME, NEWS_LINE, TOAST_TEXT },
  );
  await sleep(380);
}

async function geometry(page) {
  return page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        display: cs.display,
        visibility: cs.visibility,
        pointerEvents: cs.pointerEvents,
        zIndex: cs.zIndex,
      };
    };
    const card = document.querySelector('.fun-poll');
    const toast = document.getElementById('toast');
    const options = [...document.querySelectorAll('.fun-poll .fun-options button')];
    return {
      viewport: { width: innerWidth, height: innerHeight },
      docScrollW: document.documentElement.scrollWidth,
      card: rect(card),
      cardHidden: Boolean(card?.hidden),
      cardClass: card?.className ?? '',
      toastHidden: Boolean(toast?.classList.contains('is-hidden')),
      toastText: (toast?.textContent ?? '').trim(),
      toast: rect(toast),
      question: rect(card?.querySelector('strong')),
      questionText: (card?.querySelector('strong')?.textContent ?? '').trim(),
      options: options.map(rect),
      optionTexts: options.map((b) => (b.textContent ?? '').trim()),
      skip: rect(card?.querySelector('.fun-skip')),
      time: rect(card?.querySelector('.fun-time')),
      timeText: (card?.querySelector('.fun-time')?.textContent ?? '').trim(),
      broadcast: rect(card?.querySelector('.fun-broadcast')),
      broadcastText: (card?.querySelector('.fun-broadcast')?.textContent ?? '').trim(),
      canvas: rect(document.getElementById('game')),
      hits: options.map((b) => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit === b;
      }),
      skipHit: (() => {
        const b = card?.querySelector('.fun-skip');
        if (!b) return false;
        const r = b.getBoundingClientRect();
        return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b;
      })(),
    };
  });
}

async function clickCenter(page, rect, hasTouch) {
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (hasTouch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  await sleep(40);
}

async function screenshot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  console.log(`  📷 ${file}`);
}

function insideViewport(r, vp) {
  return r.left >= -1 && r.top >= -1 && r.right <= vp.width + 1 && r.bottom <= vp.height + 1;
}

const viewports = [
  { name: 'desktop-1280x800', viewport: { width: 1280, height: 800 }, opts: { dpr: 1 }, baseToastTop: 148 },
  { name: 'portrait-390x844', viewport: { width: 390, height: 844 }, opts: { dpr: 2, hasTouch: true, isMobile: true }, baseToastTop: 162 },
  { name: 'landscape-844x390', viewport: { width: 844, height: 390 }, opts: { dpr: 2, hasTouch: true, isMobile: true }, baseToastTop: 98 },
  { name: 'narrow-landscape-667x375', viewport: { width: 667, height: 375 }, opts: { dpr: 2, hasTouch: true, isMobile: true }, baseToastTop: 98 },
];

let idSeq = 0;
const nextId = (label) => `${label}-${++idSeq}`;

for (const vp of viewports) {
  console.log(`\n[fun-poll-toast] ${vp.name}`);
  const { context, page, errors } = await openPage(vp.viewport, vp.opts);

  // No Q&A: the toast keeps its original position.
  await setScenario(page, 'none', true, nextId('base'));
  const base = await geometry(page);
  ok(base.cardHidden && base.card.display === 'none', `${vp.name}: no poll when Q&A absent`);
  ok(!base.toastHidden && base.toastText === TOAST_TEXT, `${vp.name}: toast visible without Q&A`);
  ok(Math.abs(base.toast.top - vp.baseToastTop) < 1.5, `${vp.name}: toast keeps original no-Q&A top (${vp.baseToastTop})`, base.toast);
  await screenshot(page, `${vp.name}-toast-no-poll.png`);

  // Prompt without toast: baseline card geometry.
  await setScenario(page, 'prompt', false, nextId('prompt-clean'));
  const promptClean = await geometry(page);
  ok(promptClean.toastHidden && promptClean.toast.display === 'none', `${vp.name}: toast hidden in clean prompt check`);
  ok(!promptClean.cardHidden && promptClean.card.display === 'block', `${vp.name}: prompt card visible`);
  ok(promptClean.questionText === PROMPT_TEXT, `${vp.name}: prompt text matches`);
  ok(JSON.stringify(promptClean.optionTexts) === JSON.stringify(CHOICES), `${vp.name}: both choice labels match`, promptClean.optionTexts);
  ok(promptClean.timeText === '8s', `${vp.name}: countdown visible`, promptClean.timeText);

  // Prompt with toast: options + skip remain clear and clickable, poll does not shift.
  await setScenario(page, 'prompt', true, nextId('prompt-toast'));
  const promptToast = await geometry(page);
  ok(!promptToast.toastHidden && promptToast.toastText === TOAST_TEXT, `${vp.name}: toast visible with prompt`);
  ok(!overlap(promptToast.card, promptToast.toast), `${vp.name}: prompt card and toast do not overlap`, { card: promptToast.card, toast: promptToast.toast });
  for (const key of ['question', 'skip', 'time']) {
    ok(!overlap(promptToast[key], promptToast.toast), `${vp.name}: ${key} does not overlap toast`, { [key]: promptToast[key], toast: promptToast.toast });
  }
  for (const [i, option] of promptToast.options.entries()) {
    ok(!overlap(option, promptToast.toast), `${vp.name}: option ${i + 1} does not overlap toast`, { option, toast: promptToast.toast });
    ok(insideViewport(option, vp.viewport), `${vp.name}: option ${i + 1} inside viewport`, option);
    ok(option.width >= 40 && option.height >= 40, `${vp.name}: option ${i + 1} touch target >= 40px`, option);
    ok(promptToast.hits[i], `${vp.name}: option ${i + 1} receives hit at center`);
  }
  ok(promptToast.skip.width >= 40 && promptToast.skip.height >= 40, `${vp.name}: skip touch target >= 40px`, promptToast.skip);
  ok(insideViewport(promptToast.skip, vp.viewport), `${vp.name}: skip inside viewport`, promptToast.skip);
  ok(promptToast.skipHit, `${vp.name}: skip receives hit at center`);
  ok(
    Math.abs(promptToast.card.left - promptClean.card.left) < 1 &&
      Math.abs(promptToast.card.top - promptClean.card.top) < 1 &&
      Math.abs(promptToast.card.width - promptClean.card.width) < 1 &&
      Math.abs(promptToast.card.height - promptClean.card.height) < 1,
    `${vp.name}: poll card stays fixed when toast appears`,
    { clean: promptClean.card, withToast: promptToast.card },
  );
  ok(promptToast.toast.top >= promptToast.card.bottom + 3, `${vp.name}: toast sits below prompt card`, { cardBottom: promptToast.card.bottom, toastTop: promptToast.toast.top });
  ok(insideViewport(promptToast.toast, vp.viewport), `${vp.name}: moved toast inside viewport`, promptToast.toast);
  ok(promptToast.canvas.width === vp.viewport.width && promptToast.canvas.height === vp.viewport.height, `${vp.name}: game canvas still fills viewport`);
  ok(promptToast.docScrollW <= vp.viewport.width, `${vp.name}: no horizontal overflow`, promptToast.docScrollW);
  await screenshot(page, `${vp.name}-prompt-toast.png`);

  // Broadcast with toast: news card also stays clear of toast.
  await setScenario(page, 'news', false, nextId('news-clean'));
  const newsClean = await geometry(page);
  ok(newsClean.toastHidden, `${vp.name}: toast hidden in clean news check`);
  ok(newsClean.options.every((o) => o.width === 0 && o.height === 0) && newsClean.skip.display === 'none', `${vp.name}: choice/skip hidden during broadcast`);
  ok(newsClean.broadcast.display === 'block', `${vp.name}: broadcast visible`);
  ok(newsClean.broadcastText.includes(NEWS_NAME) && newsClean.broadcastText.includes(NEWS_LINE), `${vp.name}: broadcast text matches`, newsClean.broadcastText);

  await setScenario(page, 'news', true, nextId('news-toast'));
  const newsToast = await geometry(page);
  ok(!newsToast.toastHidden && newsToast.toastText === TOAST_TEXT, `${vp.name}: toast visible with broadcast`);
  ok(newsToast.cardClass.includes('is-news'), `${vp.name}: news card state active`);
  ok(!overlap(newsToast.card, newsToast.toast), `${vp.name}: broadcast card and toast do not overlap`, { card: newsToast.card, toast: newsToast.toast });
  ok(!overlap(newsToast.broadcast, newsToast.toast), `${vp.name}: broadcast text and toast do not overlap`, { broadcast: newsToast.broadcast, toast: newsToast.toast });
  ok(newsToast.options.every((o) => o.width === 0 && o.height === 0) && newsToast.skip.display === 'none', `${vp.name}: buttons stay hidden during broadcast`);
  ok(newsToast.toast.top >= newsToast.card.bottom + 3, `${vp.name}: toast sits below broadcast card`, { cardBottom: newsToast.card.bottom, toastTop: newsToast.toast.top });
  ok(insideViewport(newsToast.toast, vp.viewport), `${vp.name}: moved toast inside viewport during broadcast`, newsToast.toast);
  ok(
    Math.abs(newsToast.card.top - newsClean.card.top) < 1 &&
      Math.abs(newsToast.card.height - newsClean.card.height) < 1 &&
      Math.abs(newsToast.card.width - newsClean.card.width) < 1,
    `${vp.name}: broadcast card stays fixed when toast appears`,
    { clean: newsClean.card, withToast: newsToast.card },
  );
  await screenshot(page, `${vp.name}-news-toast.png`);

  // Actual taps/clicks reach option buttons and skip through the real overlay stack.
  for (const kind of ['option0', 'option1', 'skip']) {
    const id = nextId(`click-${kind}`);
    await setScenario(page, 'prompt', true, id);
    const geo = await geometry(page);
    if (kind === 'skip') await clickCenter(page, geo.skip, Boolean(vp.opts.hasTouch));
    else await clickCenter(page, geo.options[kind === 'option0' ? 0 : 1], Boolean(vp.opts.hasTouch));
    const actions = await page.evaluate(() => window.__pollActions.slice());
    const last = actions[actions.length - 1];
    const expectedChoice = kind === 'option0' ? 0 : kind === 'option1' ? 1 : null;
    ok(
      last && last.type === 'poll' && last.id === id && last.choice === expectedChoice,
      `${vp.name}: tapping ${kind} sends ${expectedChoice === null ? 'skip' : `choice ${expectedChoice}`}`,
      last,
    );
    const after = await geometry(page);
    ok(after.cardHidden && after.card.display === 'none', `${vp.name}: card hides after ${kind}`);
    ok(Math.abs(after.toast.top - vp.baseToastTop) < 1.5, `${vp.name}: toast returns to no-Q&A position after ${kind}`, after.toast);
  }

  ok(errors.length === 0, `${vp.name}: no page/console errors`, errors.slice(0, 5));
  await context.close();
}

console.log(`\nfun-poll-toast: ${passed} assertions passed`);
console.log(`screenshots: ${SHOT_DIR}`);
await browser.close();
await vite.close();
