// Real-browser UI checks for the party mini-game overlay (PartyGameUI).
// Uses an ephemeral Vite port (never 19246) and mounts the module into the real #app.
// Tests cover all 11 games, 8 players, lock/reveal/cancel/reconnect/spectator,
// keyboard/mouse/touch, XSS-safe rendering and mobile portrait / short landscape layout.
// Usage: node tests/party-game.ui.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOT_DIR = process.env.PARTY_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'party-game-ui-'));
fs.mkdirSync(SHOT_DIR, { recursive: true });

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

const PLAYERS = [
  { playerId: 'p1', name: '小满', score: 1200 },
  { playerId: 'p2', name: '阿豆', score: 980 },
  { playerId: 'p3', name: '团子', score: 1450 },
  { playerId: 'p4', name: '可可', score: 760 },
  { playerId: 'p5', name: '布丁', score: 1560 },
  { playerId: 'p6', name: '栗子', score: 640 },
  { playerId: 'p7', name: '年糕', score: 520 },
  { playerId: 'p8', name: '麻薯', score: 880 },
];
const SELF = 'p3';
const START = 10000;
const OPEN = 13000;
const DEADLINE = 15000;
const CLOSE = 17000;

const RESULTS_SPEC = [
  { playerId: 'p1', won: true, delta: 20 },
  { playerId: 'p2', won: false, delta: -10 },
  { playerId: 'p3', won: true, delta: 20 },
  { playerId: 'p4', won: false, delta: -10 },
  { playerId: 'p5', won: false, delta: -10 },
  { playerId: 'p6', won: false, delta: -10 },
  { playerId: 'p7', won: false, delta: 0 },
  { playerId: 'p8', won: false, delta: 0 },
];

const CHOICES = {
  G02: [
    { id: 'A', label: '苹果' },
    { id: 'B', label: '香蕉' },
    { id: 'C', label: '橘子' },
    { id: 'D', label: '葡萄' },
  ],
  G03: [
    { id: 'A', label: 'A' },
    { id: 'B', label: 'B' },
  ],
  G04: [1, 2, 3, 4, 5, 6].map((n) => ({ id: String(n), label: String(n) })),
  G05: [
    { id: 'A', label: '路灯' },
    { id: 'B', label: '邮筒' },
    { id: 'C', label: '长椅' },
    { id: 'D', label: '消防栓' },
  ],
  G06: [
    { id: 'A', label: '苹果', size: 0.6 },
    { id: 'B', label: '西瓜', size: 1.5 },
    { id: 'C', label: '篮球', size: 1.1 },
    { id: 'D', label: '气球', size: 0.9 },
  ],
  G07: [
    { id: '0', label: '左边' },
    { id: '1', label: '中间' },
    { id: '2', label: '右边' },
  ],
  G08: [
    { id: 'A', label: '糖水街', size: 12 },
    { id: 'B', label: '烧烤街', size: 9 },
    { id: 'C', label: '面馆街', size: 6 },
  ],
  G09: [
    { id: 'rock', label: '石头' },
    { id: 'scissors', label: '剪刀' },
    { id: 'paper', label: '布' },
  ],
  G11: [1, 2, 3, 4, 5].map((n) => ({ id: String(n), label: String(n) })),
  G12: [
    { id: 'A', label: '出口 A' },
    { id: 'B', label: '出口 B' },
    { id: 'C', label: '出口 C' },
  ],
};

const G12_ROADS = [
  { from: 0, to: 1, blocked: false },
  { from: 0, to: 2, blocked: true },
  { from: 0, to: 3, blocked: false },
  { from: 1, to: 2, blocked: false },
  { from: 2, to: 3, blocked: false },
  { from: 1, to: 4, blocked: false },
  { from: 2, to: 4, blocked: true },
  { from: 2, to: 5, blocked: false },
  { from: 3, to: 6, blocked: false },
  { from: 1, to: 5, blocked: true },
];

const G05_ITEMS = ['路灯', '邮筒', '长椅', '消防栓', '电话亭', '垃圾桶'];

let gameSeq = 0;
function makeGame(game, over = {}) {
  gameSeq += 1;
  const id = over.id ?? `evt-${game}-${gameSeq}`;
  const base = {
    id,
    game,
    players: PLAYERS.map((p) => ({ ...p })),
    question: {
      title: `题目 ${game}`,
      prompt: `请完成 ${game} 的挑战`,
      choices: (CHOICES[game] || []).map((c) => ({ ...c })),
      items: game === 'G05' ? G05_ITEMS.slice() : undefined,
      radius: game === 'G06' ? 1.2 : undefined,
      swaps: game === 'G07' ? [[0, 1], [1, 2], [0, 2]] : undefined,
      goldIndex: game === 'G07' ? 1 : undefined,
      roads: game === 'G12' ? G12_ROADS.map((r) => ({ ...r })) : undefined,
    },
    startMs: START,
    openMs: game === 'G07' ? START + 3500 : OPEN,
    deadlineMs: game === 'G07' ? START + 5500 : DEADLINE,
    closeMs: game === 'G07' ? START + 7500 : CLOSE,
  };
  const merged = { ...base, ...over };
  merged.question = { ...base.question, ...(over.question || {}) };
  if (merged.question.items === undefined) delete merged.question.items;
  if (merged.question.radius === undefined) delete merged.question.radius;
  if (merged.question.swaps === undefined) delete merged.question.swaps;
  if (merged.question.goldIndex === undefined) delete merged.question.goldIndex;
  if (merged.question.roads === undefined) delete merged.question.roads;
  return merged;
}

function makeResults(game, answer, opts = {}) {
  const choices = (CHOICES[game] || []).map((c) => c.id);
  const alt = choices.find((id) => id !== answer) ?? answer;
  if (game === 'G01') {
    const dice = [
      [6, 6, 5],
      [3, 4, 2],
      [5, 5, 6],
      [2, 2, 1],
      [4, 4, 4],
      [1, 6, 1],
      [3, 3, 3],
      [5, 2, 5],
    ];
    return PLAYERS.map((p, i) => ({
      playerId: p.playerId,
      dice: dice[i].slice(),
      delta: RESULTS_SPEC[i].delta,
      won: RESULTS_SPEC[i].won,
    }));
  }
  if (game === 'G08') {
    const spec = opts.spec || [
      { choice: 'A', delta: -5, won: false },
      { choice: 'A', delta: -5, won: false },
      { choice: 'A', delta: -5, won: false },
      { choice: 'A', delta: -5, won: false },
      { choice: 'B', delta: 15, won: true },
      { choice: 'C', delta: 5, won: false },
      { choice: undefined, delta: -5, won: false },
      { choice: undefined, delta: 0, won: false },
    ];
    return PLAYERS.map((p, i) => ({
      playerId: p.playerId,
      choice: spec[i].choice,
      delta: spec[i].delta,
      won: spec[i].won,
    }));
  }
  return PLAYERS.map((p, i) => ({
    playerId: p.playerId,
    choice: RESULTS_SPEC[i].won ? answer : alt,
    delta: RESULTS_SPEC[i].delta,
    won: RESULTS_SPEC[i].won,
  }));
}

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
    // The live app may already have mounted its own hidden PartyGameUI layer;
    // remove it in this test page so the test instance is the only overlay in #app.
    for (const old of document.querySelectorAll('#app > .party-game-layer')) old.remove();
    const mod = await import('/src/game/partyGameUI.ts');
    window.__partyActions = [];
    window.__partyUI = new mod.PartyGameUI(document.getElementById('app'), (action) => {
      window.__partyActions.push(action);
    });
    window.__partyReset = () => {
      window.__partyUI.update(undefined, '', 0);
      window.__partyActions.length = 0;
    };
  });
  await page.evaluate(() => document.fonts.ready);
  await sleep(60);
  return { context, page, errors };
}

async function update(page, game, selfId, nowMs) {
  await page.evaluate(({ game, selfId, nowMs }) => window.__partyUI.update(game, selfId, nowMs), { game, selfId, nowMs });
}
async function reset(page) {
  await page.evaluate(() => window.__partyReset());
}
async function actionsOf(page) {
  return page.evaluate(() => window.__partyActions.slice());
}
async function clearActions(page) {
  await page.evaluate(() => {
    window.__partyActions.length = 0;
  });
}
async function textOf(page, sel) {
  return page.evaluate((s) => {
    const el = document.querySelector(s);
    return el ? (el.textContent || '').trim() : null;
  }, sel);
}
async function countOf(page, sel) {
  return page.evaluate((s) => document.querySelectorAll(s).length, sel);
}
async function screenshot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file });
  console.log(`  📷 ${file}`);
  return file;
}

function assertResultCards(cards, selfId, expected, label) {
  ok(cards.length === expected, `${label}: shows all 8 player results`, cards);
  ok(cards.every((c) => c.name && c.badge && c.deltaText !== undefined), `${label}: each card has name, win/loss and score delta`, cards);
  ok(cards.some((c) => c.playerId === selfId && c.self), `${label}: self card is highlighted`, cards.map((c) => c.playerId));
}

try {
  // =========================================================================
  // Suite 1: desktop functional coverage
  // =========================================================================
  console.log('\n[1] initial collapsed state + all 11 games rendered with 8 players');
  {
    const { context, page, errors } = await openPage({ width: 1280, height: 800 }, { dpr: 1 });
    await page.evaluate(() => window.__partyUI.update(undefined, '', 0));
    const collapsed = await page.evaluate(() => {
      const layer = document.querySelector('.party-game-layer');
      const cs = getComputedStyle(layer);
      const r = layer.getBoundingClientRect();
      return {
        exists: Boolean(layer),
        parentId: layer?.parentElement?.id,
        display: cs.display,
        hidden: layer.hidden,
        ariaHidden: layer.getAttribute('aria-hidden'),
        width: r.width,
        height: r.height,
        text: layer.textContent.trim(),
        buttons: layer.querySelectorAll('button').length,
        panelChildren: document.querySelector('.pg-panel')?.childElementCount ?? -1,
      };
    });
    ok(collapsed.exists && collapsed.parentId === 'app', 'layer is mounted under #app', collapsed);
    ok(collapsed.display === 'none' && collapsed.hidden && collapsed.ariaHidden === 'true' && collapsed.width === 0, 'undefined game fully collapses (display none, hidden, no hit area)', collapsed);
    ok(collapsed.text === '' && collapsed.buttons === 0 && collapsed.panelChildren === 0, 'collapsed layer has no leftover text/buttons/panel content', collapsed);

    console.log('\n[2] G01 dice auto-roll animation + results (no manual roll, no sends)');
    {
      let game = makeGame('G01', { startMs: START, openMs: START + 1500, deadlineMs: START + 2000, closeMs: START + 4000 });
      await update(page, game, SELF, START + 100);
      const g1 = await page.evaluate(() => {
        const dice = [...document.querySelectorAll('.pg-die')];
        return {
          phase: document.querySelector('.pg-panel')?.dataset.phase,
          title: document.querySelector('.pg-title')?.textContent,
          count: document.querySelectorAll('.pg-count')[0]?.textContent,
          diceCount: dice.length,
          faces: dice.map((d) => d.dataset.face),
          buttons: document.querySelectorAll('.pg-choice').length,
          roster: document.querySelectorAll('.pg-rost').length,
          layerDisplay: getComputedStyle(document.querySelector('.party-game-layer')).display,
          role: document.querySelector('.pg-panel')?.getAttribute('role'),
          modal: document.querySelector('.pg-panel')?.getAttribute('aria-modal'),
        };
      });
      ok(g1.phase === 'rolling' && g1.diceCount === 3 && g1.buttons === 0, 'G01 shows three auto-rolling dice and zero manual-roll buttons', g1);
      ok(g1.title === '三枚六面骰' && g1.count === '8 人' && g1.roster === 8, 'G01 header shows 8-player room roster', g1);
      ok(g1.layerDisplay !== 'none' && g1.role === 'dialog' && g1.modal === 'true', 'overlay appears as an accessible modal dialog');
      await update(page, game, SELF, START + 1050);
      const facesB = await page.evaluate(() => [...document.querySelectorAll('.pg-die')].map((d) => d.dataset.face));
      ok(facesB.join(',') !== g1.faces.join(','), 'G01 dice faces advance with the server clock', { a: g1.faces, b: facesB });
      await update(page, game, SELF, START + 1700);
      const waitG1 = await page.evaluate(() => ({
        waiting: document.querySelectorAll('.pg-die.is-waiting').length,
        text: document.querySelector('.pg-dice-note')?.textContent,
      }));
      ok(waitG1.waiting === 3 && waitG1.text === '即将揭晓', 'G01 pauses on ? dice until reveal', waitG1);
      await update(page, game, SELF, START + 2000);
      ok((await countOf(page, '.pg-die.is-waiting')) === 3, 'G01 remains waiting before results payload arrives');

      game = { ...game, results: makeResults('G01') };
      await update(page, game, SELF, START + 2000);
      const g1res = await page.evaluate(() => ({
        cards: [...document.querySelectorAll('.pg-result')].map((c) => ({
          playerId: c.dataset.player,
          self: c.dataset.self === 'true',
          won: c.dataset.won,
          delta: c.dataset.delta,
          deltaText: c.querySelector('.pg-result-delta')?.textContent,
          badge: c.querySelector('.pg-result-badge')?.textContent,
          name: c.querySelector('.pg-result-name')?.textContent,
          dice: [...c.querySelectorAll('.pg-mini-die')].map((d) => d.dataset.face),
          total: c.dataset.total,
        })),
      }));
      assertResultCards(g1res.cards, SELF, 8, 'G01 results');
      ok(g1res.cards[0].dice.join(',') === '6,6,5' && g1res.cards[0].total === '17', 'G01 reveal shows every die and total points', g1res.cards[0]);
      ok(g1res.cards[2].self && g1res.cards[2].badge === '胜' && g1res.cards[2].deltaText === '+20', 'G01 self card shows win + score gain');
      ok(g1res.cards[1].badge === '负' && g1res.cards[1].deltaText === '-10', 'G01 loser card shows loss + deduction');
      ok((await actionsOf(page)).length === 0, 'G01 never sends any action');
      const started2 = makeGame('G01');
      await reset(page);
      await update(page, started2, SELF, START + 100);
      await page.keyboard.press('1');
      await page.keyboard.press('Enter');
      ok((await actionsOf(page)).length === 0, 'G01 cannot be manually rolled from keyboard');
    }

    console.log('\n[3] G02: pre/open gating, send exactly once, server locked ack, results, no self-close');
    {
      await reset(page);
      let game = makeGame('G02');
      await update(page, game, SELF, START + 500);
      const pre = await page.evaluate(() => ({
        phase: document.querySelector('.pg-panel')?.dataset.phase,
        buttons: [...document.querySelectorAll('.pg-choice')].map((b) => ({ id: b.dataset.choice, disabled: b.disabled, text: b.textContent.trim() })),
        status: document.querySelector('.pg-status')?.textContent,
        clock: document.querySelector('.pg-clock-text')?.textContent,
        promptTitle: document.querySelector('.pg-q-title')?.textContent,
        promptText: document.querySelector('.pg-q-text')?.textContent,
        font: getComputedStyle(document.querySelector('.pg-panel')).fontFamily,
        panelBg: getComputedStyle(document.querySelector('.pg-panel')).backgroundImage,
      }));
      ok(pre.phase === 'pre' && pre.buttons.length === 4 && pre.buttons.every((b) => b.disabled), 'G02 pre-open shows 4 disabled ABCD choices', pre);
      ok(pre.status === '准备中…' && pre.clock.startsWith('准备'), 'G02 pre-open shows preparation status/countdown', pre);
      ok(pre.promptTitle.includes('G02') && pre.promptText.includes('G02'), 'prompt title and prompt text from question are rendered');
      ok(pre.panelBg.includes('linear-gradient'), 'CSS is loaded and styles the panel', pre.panelBg);
      await page.evaluate(() => {
        const b = document.querySelector('.pg-choice[data-choice="A"]');
        b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      ok((await actionsOf(page)).length === 0, 'pre-open forced click never sends');

      await update(page, game, SELF, START + 3000);
      const opened = await page.evaluate(() => ({
        phase: document.querySelector('.pg-panel')?.dataset.phase,
        enabled: [...document.querySelectorAll('.pg-choice')].map((b) => ({ id: b.dataset.choice, disabled: b.disabled })),
        clock: document.querySelector('.pg-clock-text')?.textContent,
        status: document.querySelector('.pg-status')?.textContent,
      }));
      ok(opened.phase === 'open' && opened.enabled.every((b) => !b.disabled), 'G02 opens selection with enabled choices', opened);
      ok(opened.status === '请选择一个答案' && opened.clock.startsWith('剩余'), 'G02 open shows countdown and selection status', opened);

      await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', {key:'a', repeat:true, cancelable:true})));
      ok((await actionsOf(page)).length === 0, 'held movement key cannot lock an answer on opening');
      await page.evaluate(() => {
        const ui = window.__partyUI;
        const send = ui.send;
        ui.send = () => false;
        document.querySelector('.pg-choice[data-choice="A"]').click();
        ui.send = send;
      });
      ok(await page.locator('.pg-choice[data-choice="A"]').isEnabled(), 'failed send leaves the player free to retry');
      await page.click('.pg-choice[data-choice="B"]');
      await sleep(30);
      let acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].type === 'answer' && acts[0].id === game.id && acts[0].choice === 'B', 'mouse click sends one answer action for the chosen id', acts);
      const pending = await page.evaluate(() => ({
        status: document.querySelector('.pg-status')?.textContent,
        selected: document.querySelector('.pg-choice[data-choice="B"]')?.classList.contains('is-selected'),
        pendingCls: document.querySelector('.pg-choice[data-choice="B"]')?.classList.contains('is-pending'),
        lockedCls: document.querySelector('.pg-choice[data-choice="B"]')?.classList.contains('is-locked'),
        disabled: [...document.querySelectorAll('.pg-choice')].every((b) => b.disabled),
      }));
      ok(pending.selected && pending.pendingCls && !pending.lockedCls && pending.disabled, 'after click choice is pending/locked locally while awaiting server ack', pending);
      ok(pending.status.includes('已选择'), 'pending status shows chosen label', pending.status);

      await page.evaluate(() => {
        const b = document.querySelector('.pg-choice[data-choice="A"]');
        b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      await page.click('.pg-choice[data-choice="C"]', { force: true }).catch(() => {});
      await page.keyboard.press('1');
      ok((await actionsOf(page)).length === 1, 'no duplicate sends before/after local lock (mouse, forced click, keyboard)');

      game = { ...game, locked: 'B' };
      await update(page, game, SELF, START + 3400);
      const acked = await page.evaluate(() => ({
        status: document.querySelector('.pg-status')?.textContent,
        selected: document.querySelector('.pg-choice[data-choice="B"]')?.classList.contains('is-selected'),
        lockedCls: document.querySelector('.pg-choice[data-choice="B"]')?.classList.contains('is-locked'),
        lockedData: document.querySelector('.pg-choice[data-choice="B"]')?.dataset.selected,
      }));
      ok(acked.selected && acked.lockedCls, 'server game.locked acknowledges selection and marks it locked', acked);
      ok(acked.status === '已锁定：香蕉' && acked.lockedData === 'true', 'locked status shows resolved choice label', acked);
      ok((await actionsOf(page)).length === 1, 'server lock ack never triggers another send');

      // Server timeout / deadline then results; client must not self-close at closeMs.
      game = { ...game, results: makeResults('G02', 'B'), answer: 'B' };
      await update(page, game, SELF, DEADLINE);
      const result = await page.evaluate(() => ({
        phase: document.querySelector('.pg-panel')?.dataset.phase,
        answer: document.querySelector('.pg-answer')?.textContent,
        cards: [...document.querySelectorAll('.pg-result')].map((c) => ({
          playerId: c.dataset.player,
          self: c.dataset.self === 'true',
          won: c.dataset.won,
          delta: c.dataset.delta,
          deltaText: c.querySelector('.pg-result-delta')?.textContent,
          badge: c.querySelector('.pg-result-badge')?.textContent,
          name: c.querySelector('.pg-result-name')?.textContent,
          choice: c.querySelector('.pg-result-choice')?.textContent,
        })),
        buttons: document.querySelectorAll('.pg-choice').length,
      }));
      ok(result.phase === 'results' && result.buttons === 0, 'results phase replaces choices', result);
      ok(result.answer === '正确答案：香蕉', 'results reveal the correct answer', result.answer);
      assertResultCards(result.cards, SELF, 8, 'G02 results');
      ok(result.cards[0].won === 'true' && result.cards[0].badge === '胜' && result.cards[0].deltaText === '+20', 'winner shows 胜 and positive delta');
      ok(result.cards[1].won === 'false' && result.cards[1].badge === '负' && result.cards[1].deltaText === '-10', 'loser shows 负 and negative delta');
      ok(result.cards[6].deltaText === '0', 'zero delta is displayed cleanly');
      await update(page, game, SELF, CLOSE + 5000);
      ok((await page.evaluate(() => getComputedStyle(document.querySelector('.party-game-layer')).display)) !== 'none' && (await countOf(page, '.pg-result')) === 8, 'results stay visible past closeMs until server sends undefined (never self-close)');
      await update(page, game, SELF, CLOSE + 8000);
      ok((await page.evaluate(() => document.querySelector('.pg-panel').dataset.phase)) === 'results', 'results remain until explicit server close');
      await screenshot(page, 'desktop-g02-results.png');
      await update(page, undefined, SELF, CLOSE + 8200);
      const gone = await page.evaluate(() => {
        const layer = document.querySelector('.party-game-layer');
        return { display: getComputedStyle(layer).display, hidden: layer.hidden, children: document.querySelector('.pg-panel').childElementCount };
      });
      ok(gone.display === 'none' && gone.hidden && gone.children === 0, 'server close (undefined) fully collapses overlay again', gone);
    }

    console.log('\n[4] pre-open / deadline / results never send (all active games)');
    {
      for (const gid of ['G03', 'G04', 'G05', 'G06', 'G07', 'G08', 'G09', 'G11', 'G12']) {
        await reset(page);
        let game = makeGame(gid);
        await update(page, game, SELF, START + 100);
        await page.evaluate(() => {
          const b = document.querySelector('.pg-choice');
          if (b) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
        await page.keyboard.press('1');
        ok((await actionsOf(page)).length === 0, `${gid}: no send before open`);
        game = { ...game, locked: 'A' };
        await update(page, game, SELF, game.openMs + 400);
        await page.keyboard.press('1');
        ok((await actionsOf(page)).length === 0, `${gid}: no send when server already locked`);
        await reset(page);
        game = { ...makeGame(gid) };
        await update(page, game, SELF, game.deadlineMs + 10);
        const phase = await page.evaluate(() => document.querySelector('.pg-panel')?.dataset.phase);
        await page.evaluate(() => {
          const b = document.querySelector('.pg-choice');
          if (b) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        });
        await page.keyboard.press('1');
        ok(phase === 'closed' && (await actionsOf(page)).length === 0, `${gid}: no send after deadline (closed waiting reveal)`);
      }
      await update(page, undefined, SELF, 0);
      await reset(page);
    }

    console.log('\n[5] G03/G04/G11 choices + G05 memory/missing + G08 stocks + G09 gestures');
    {
      // G03 minority: two choices A/B, keyboard digit sends exact id.
      await reset(page);
      let g3 = makeGame('G03');
      await update(page, g3, SELF, START + 3000);
      ok((await countOf(page, '.pg-choice')) === 2, 'G03 renders A/B minority choices');
      await page.keyboard.press('2');
      await sleep(20);
      let acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'B', 'G03 keyboard digit 2 sends choice B', acts);
      await reset(page);

      let g4 = makeGame('G04');
      await update(page, g4, SELF, START + 3000);
      const g4labels = await page.evaluate(() => [...document.querySelectorAll('.pg-choice')].map((b) => b.dataset.choice));
      ok(g4labels.join(',') === '1,2,3,4,5,6', 'G04 renders numeric 1–6 choices', g4labels);
      await page.click('.pg-choice[data-choice="5"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === '5', 'G04 click sends chosen number');
      await reset(page);

      let g11 = makeGame('G11');
      await update(page, g11, SELF, START + 3000);
      const g11labels = await page.evaluate(() => [...document.querySelectorAll('.pg-choice')].map((b) => b.dataset.choice));
      ok(g11labels.join(',') === '1,2,3,4,5', 'G11 renders bid choices 1–5', g11labels);
      await page.click('.pg-choice[data-choice="3"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === '3', 'G11 click sends chosen bid');
      await reset(page);

      // G05 observe 6 items then one becomes empty; reconnect mid-open still works.
      let g5 = makeGame('G05', { question: { choices: [], items: G05_ITEMS.slice() } });
      await update(page, g5, SELF, START + 400);
      const memPre = await page.evaluate(() => ({
        items: [...document.querySelectorAll('.pg-memory-card')].map((c) => ({ label: c.querySelector('.pg-memory-label')?.textContent, missing: c.classList.contains('is-missing') })),
        buttons: [...document.querySelectorAll('.pg-choice')].map((b) => ({ id: b.dataset.choice, disabled: b.disabled })),
      }));
      ok(memPre.items.length === 6 && memPre.items.every((i) => !i.missing) && memPre.items.map((i) => i.label).join(',') === G05_ITEMS.join(','), 'G05 pre-open shows all six city items in order', memPre.items);
      ok(memPre.buttons.length === 0, 'G05 memory phase withholds the four options until the item disappears');
      await update(page, g5, SELF, OPEN + 30);
      ok((await countOf(page, '.pg-choice')) === 0, 'G05 never offers placeholder choices while the opening packet is late');
      await update(page, { ...g5, question: { ...g5.question, choices: CHOICES.G05.map((c) => ({ ...c })), items: ['路灯', '邮筒', '', '消防栓', '电话亭', '垃圾桶'] } }, SELF, START + 3000);
      const memOpen = await page.evaluate(() => ({
        missing: [...document.querySelectorAll('.pg-memory-card')].map((c, i) => ({ i, missing: c.classList.contains('is-missing'), label: c.querySelector('.pg-memory-label')?.textContent })),
        buttons: [...document.querySelectorAll('.pg-choice')].map((b) => ({ id: b.dataset.choice, disabled: b.disabled, text: b.textContent.trim() })),
        missingStyle: getComputedStyle(document.querySelector('.pg-memory-card.is-missing')).borderStyle,
      }));
      const missing = memOpen.missing.filter((m) => m.missing);
      ok(missing.length === 1 && missing[0].i === 2 && missing[0].label === '？' && memOpen.missingStyle === 'dashed', 'G05 open marks exactly the empty item index as missing with placeholder', memOpen.missing);
      ok(memOpen.missing[0] && memOpen.missing[3].label === '消防栓' && memOpen.buttons.length === 4 && memOpen.buttons.every((b) => !b.disabled), 'G05 open keeps other items and enables 4 options');
      await page.click('.pg-choice[data-choice="C"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'C', 'G05 click sends option id C');
      // reconnect mid-open: fresh state sees missing item without prior memory frame.
      await reset(page);
      const g5re = makeGame('G05', {
        id: g5.id,
        question: { ...g5.question, choices: CHOICES.G05.map((c) => ({ ...c })), items: ['路灯', '邮筒', '', '消防栓', '电话亭', '垃圾桶'] },
      });
      await update(page, g5re, SELF, START + 3500);
      const rec = await page.evaluate(() => ({
        missing: document.querySelectorAll('.pg-memory-card.is-missing').length,
        missingLabel: document.querySelector('.pg-memory-card.is-missing .pg-memory-label')?.textContent,
        enabled: [...document.querySelectorAll('.pg-choice')].every((b) => !b.disabled),
      }));
      ok(rec.missing === 1 && rec.missingLabel === '？' && rec.enabled, 'G05 reconnect mid-open rebuilds missing slot and options from snapshot', rec);
      await reset(page);

      // G08 streets + results summary.
      let g8 = makeGame('G08');
      await update(page, g8, SELF, START + 3000);
      const streets = await page.evaluate(() => [...document.querySelectorAll('.pg-street')].map((b) => ({
        id: b.dataset.choice,
        label: b.querySelector('.pg-choice-label')?.textContent,
        stock: b.querySelector('.pg-street-stock')?.textContent,
        width: b.getBoundingClientRect().width,
        height: b.getBoundingClientRect().height,
      })));
      ok(streets.length === 3 && streets.every((s) => s.stock.startsWith('库存')), 'G08 shows three streets with random stock values', streets);
      await page.click('.pg-choice[data-choice="B"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'B', 'G08 sends secret street choice');
      g8 = { ...g8, results: makeResults('G08') };
      await update(page, g8, SELF, DEADLINE);
      const g8res = await page.evaluate(() => ({
        chips: [...document.querySelectorAll('.pg-g08-chip')].map((c) => ({ id: c.dataset.choice, win: c.classList.contains('is-win'), text: c.textContent.trim() })),
        cards: [...document.querySelectorAll('.pg-result')].map((c) => ({
          playerId: c.dataset.player,
          self: c.dataset.self === 'true',
          won: c.dataset.won,
          delta: c.dataset.delta,
          deltaText: c.querySelector('.pg-result-delta')?.textContent,
          badge: c.querySelector('.pg-result-badge')?.textContent,
          name: c.querySelector('.pg-result-name')?.textContent,
          choice: c.querySelector('.pg-result-choice')?.textContent,
        })),
        answer: document.querySelector('.pg-answer')?.textContent,
      }));
      ok(g8res.chips.length === 3 && g8res.chips[0].text.includes('4 人') && g8res.chips[0].text.includes('人均 3'), 'G08 result summary counts only submitted choices and computes average stock', g8res.chips);
      ok(g8res.chips[1].win && g8res.chips[0].text.includes('人均 3') && g8res.chips[1].text.includes('人均 9'), 'G08 highlights winning street group (B: 9/1 beats A: 12/4)', g8res.chips);
      ok(g8res.answer === '获胜街道：烧烤街', 'G08 answer pill names winning street', g8res.answer);
      assertResultCards(g8res.cards, SELF, 8, 'G08 results');
      ok(g8res.cards[6].choice === '未选择' && g8res.cards[7].choice === '未选择', 'G08 unselected players are marked 未选择 and do not join street counts', g8res.cards.slice(6));
      ok(g8res.cards[4].badge === '胜' && g8res.cards[4].deltaText === '+15', 'G08 winning player shows 胜 and delta');
      await reset(page);

      // G09 gestures.
      let g9 = makeGame('G09');
      await update(page, g9, SELF, START + 3000);
      const gestures = await page.evaluate(() => [...document.querySelectorAll('.pg-gesture')].map((g) => g.textContent));
      ok(gestures.length === 3 && gestures.join('') === '✊✌✋', 'G09 draws rock/scissors/paper gesture icons', gestures);
      await page.click('.pg-choice[data-choice="paper"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'paper', 'G09 sends chosen gesture id');
      await reset(page);
    }

    console.log('\n[6] G06 proportional diagram + G07 shell tracking script + G12 road network');
    {
      // G06 scale diagram.
      let g6 = makeGame('G06');
      await update(page, g6, SELF, START + 3000);
      const scale = await page.evaluate(() => {
        const hole = document.querySelector('.pg-scale-hole');
        const objs = [...document.querySelectorAll('.pg-scale-obj')];
        return {
          holeR: Number(hole.getAttribute('r')),
          holeRadius: Number(hole.dataset.radius),
          objs: objs.map((o) => ({ size: Number(o.dataset.size), r: Number(o.getAttribute('r')), index: o.dataset.index })),
          captions: [...document.querySelectorAll('.pg-scale-caption')].map((t) => t.textContent),
          buttons: [...document.querySelectorAll('.pg-choice')].map((b) => ({ id: b.dataset.choice, text: b.textContent.trim() })),
        };
      });
      ok(scale.holeRadius === 1.2 && scale.objs.length === 4 && scale.buttons.length === 4, 'G06 renders sample hole + 4 scaled object options');
      ok(scale.captions.join(',') === '示例洞,A,B,C,D', 'G06 diagram labels hole and objects', scale.captions);
      for (const obj of scale.objs) {
        const ratio = obj.r / scale.holeR;
        const expected = obj.size / 1.2;
        ok(Math.abs(ratio - expected) < 0.015, `G06 object ${obj.index} is drawn to scale (size/radius=${expected.toFixed(3)})`, { ratio, expected });
      }
      await page.click('.pg-choice[data-choice="B"]');
      let acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'B', 'G06 click sends largest edible object choice');
      await reset(page);

      // G07 tracking.
      const g7 = makeGame('G07');
      await update(page, g7, SELF, START + 400);
      const g7hold = await page.evaluate(() => {
        const boxes = [...document.querySelectorAll('.pg-g07-box')].map((b) => ({
          origin: b.dataset.origin,
          pos: Number(b.dataset.pos),
          gold: b.classList.contains('is-gold'),
          mark: b.querySelector('.pg-crate-mark')?.textContent,
        }));
        const picks = [...document.querySelectorAll('.pg-g07-picks .pg-choice')].map((b) => ({ id: b.dataset.choice, disabled: b.disabled, text: b.textContent.trim() }));
        return { boxes, picks, phase: document.querySelector('.pg-panel')?.dataset.phase };
      });
      ok(g7hold.boxes.length === 3 && g7hold.boxes.map((b) => b.pos).join(',') === '0,1,2', 'G07 starts boxes at positions 0,1,2', g7hold.boxes);
      ok(g7hold.boxes[1].gold && g7hold.boxes[1].mark === '金' && g7hold.boxes.filter((b) => b.gold).length === 1, 'G07 goldIndex=1 reveals the gold box for the first second', g7hold.boxes);
      ok(g7hold.picks.map((p) => p.id).join(',') === '0,1,2' && g7hold.picks.every((p) => p.disabled), 'G07 options use ids 0,1,2 and are disabled before open', g7hold.picks);
      await page.evaluate(() => {
        const b = document.querySelector('.pg-g07-picks .pg-choice');
        b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      ok((await actionsOf(page)).length === 0, 'G07 pre-open forced click sends nothing');

      const midT1 = START + 1000 + (2500 / 3) * 0.35;
      await update(page, g7, SELF, midT1);
      const g7mid1 = await page.evaluate(() => [...document.querySelectorAll('.pg-g07-box')].map((b) => ({
        origin: b.dataset.origin,
        pos: Number(b.dataset.pos),
        gold: b.classList.contains('is-gold'),
        mark: b.querySelector('.pg-crate-mark')?.textContent,
      })));
      ok(g7mid1.every((b) => !b.gold && b.mark === '?'), 'G07 gold marker is hidden during swaps', g7mid1);
      const o1mid = g7mid1.find((b) => b.origin === '1');
      ok(o1mid.pos > 0 && o1mid.pos < 1, 'G07 first swap moves box smoothly between positions 0 and 1', g7mid1);

      // Reconnect determinism at the same server clock: reset then update same game fresh.
      await reset(page);
      await update(page, g7, SELF, midT1);
      const g7mid2 = await page.evaluate(() => [...document.querySelectorAll('.pg-g07-box')].map((b) => Number(b.dataset.pos)));
      ok(g7mid2.join(',') === g7mid1.map((b) => b.pos).join(','), 'G07 animation is driven purely by server clock (same nowMs gives same positions after reconnect)', { a: g7mid1, b: g7mid2 });

      // Mid-swap screenshot then open after 3 swaps.
      await update(page, g7, SELF, START + 1000 + (2500 / 3) * 1.5);
      const midT2 = START + 1000 + (2500 / 3) * 1.5;
      await reset(page);
      await update(page, g7, SELF, midT2);
      await screenshot(page, 'desktop-g07-mid-swap.png');

      await reset(page);
      await update(page, g7, SELF, START + 4000);
      const g7open = await page.evaluate(() => ({
        phase: document.querySelector('.pg-panel')?.dataset.phase,
        boxes: [...document.querySelectorAll('.pg-g07-box')].map((b) => ({ origin: b.dataset.origin, pos: Number(b.dataset.pos), gold: b.classList.contains('is-gold') })),
        picks: [...document.querySelectorAll('.pg-g07-picks .pg-choice')].map((b) => ({ id: b.dataset.choice, disabled: b.disabled })),
      }));
      const finalPositions = Object.fromEntries(g7open.boxes.map((b) => [b.origin, b.pos]));
      ok(finalPositions['1'] === 2, 'G07 box 1 ends at position 2 after swaps [[0,1],[1,2],[0,2]]', finalPositions);
      ok(g7open.boxes.every((b) => !b.gold) && g7open.picks.every((p) => !p.disabled), 'G07 picks open after swaps with gold hidden', g7open);
      await page.click('.pg-g07-picks .pg-choice[data-choice="2"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === '2', 'G07 sends final position id 2');
      await update(page, { ...g7, locked: '2', results: makeResults('G07', '2'), answer: '2' }, SELF, g7.deadlineMs);
      const g7res = await page.evaluate(() => ({
        answer: document.querySelector('.pg-answer')?.textContent,
        cards: document.querySelectorAll('.pg-result').length,
        selfChoice: document.querySelector('.pg-result.is-self .pg-result-choice')?.textContent,
      }));
      ok(g7res.answer === '金箱在：右边' && g7res.cards === 8 && g7res.selfChoice === '右边', 'G07 results reveal answer and chosen box label', g7res);

      // G07 weak-network cancellation.
      await reset(page);
      const g7cancel = { ...g7, id: g7.id + '-cancel', cancelled: true };
      await update(page, g7cancel, SELF, START + 3000);
      const cancel = await page.evaluate(() => ({
        title: document.querySelector('.pg-cancel-title')?.textContent,
        sub: document.querySelector('.pg-cancel-sub')?.textContent,
        buttons: document.querySelectorAll('.pg-choice').length,
        status: document.querySelector('.pg-status')?.textContent,
        phase: document.querySelector('.pg-panel')?.dataset.phase,
      }));
      ok(cancel.title === '本局已取消' && cancel.phase === 'cancelled' && cancel.buttons === 0, 'G07 cancelled shows cancellation view with no actions', cancel);
      ok(cancel.status.includes('分数不变') && cancel.sub === '分数保持不变', 'cancellation states no score change');
      await page.keyboard.press('1');
      await update(page, g7cancel, SELF, g7cancel.closeMs + 9000);
      ok((await actionsOf(page)).length === 0 && (await countOf(page, '.pg-cancel')) === 1, 'cancelled game stays visible until server undefined and sends nothing');
      await reset(page);

      // G12 roads contract.
      let g12 = makeGame('G12');
      await update(page, g12, SELF, START + 3000);
      const roads = await page.evaluate(() => {
        const svg = document.querySelector('.pg-roads');
        const nodes = [...svg.querySelectorAll('.pg-road-node')].map((n) => {
          const m = /translate\(([-\d.]+)[ ,]+([-\d.]+)\)/.exec(n.getAttribute('transform') || '');
          return {
            id: Number(n.dataset.node),
            x: m ? Number(m[1]) : NaN,
            y: m ? Number(m[2]) : NaN,
            exit: n.classList.contains('is-exit'),
            start: n.classList.contains('is-start'),
            text: n.querySelector('.pg-exit-text')?.textContent || '',
          };
        });
        const roads = [...svg.querySelectorAll('.pg-road')].map((r) => ({
          from: Number(r.dataset.from),
          to: Number(r.dataset.to),
          blocked: r.dataset.blocked === 'true',
          cls: r.classList.contains('is-blocked'),
          x1: Number(r.querySelector('.pg-road-line')?.getAttribute('x1')),
          y1: Number(r.querySelector('.pg-road-line')?.getAttribute('y1')),
          x2: Number(r.querySelector('.pg-road-line')?.getAttribute('x2')),
          y2: Number(r.querySelector('.pg-road-line')?.getAttribute('y2')),
          rubble: Boolean(r.querySelector('.pg-rubble')),
        }));
        const choices = [...svg.parentElement.parentElement.querySelectorAll('.pg-choice')].map((b) => b.dataset.choice);
        return { nodes, roads, choices, phase: document.querySelector('.pg-panel')?.dataset.phase };
      });
      ok(roads.nodes.length === 7 && roads.nodes.map((n) => n.id).join(',') === '0,1,2,3,4,5,6', 'G12 draws 7 contract nodes 0–6', roads.nodes);
      const byNode = Object.fromEntries(roads.nodes.map((n) => [n.id, n]));
      ok(byNode[0].start && byNode[0].x === 170 && byNode[0].y > byNode[1].y && byNode[0].y > byNode[2].y && byNode[0].y > byNode[3].y, 'G12 node 0 is bottom centre below middle row', byNode[0]);
      ok(byNode[1].x < byNode[2].x && byNode[2].x < byNode[3].x && Math.abs(byNode[1].y - byNode[3].y) < 1, 'G12 nodes 1,2,3 are middle row left-to-right', [byNode[1], byNode[2], byNode[3]]);
      ok(byNode[4].x < byNode[5].x && byNode[5].x < byNode[6].x && byNode[4].y < byNode[1].y && byNode[5].text === 'B', 'G12 nodes 4,5,6 are top exits A/B/C left-to-right', [byNode[4], byNode[5], byNode[6]]);
      ok(byNode[4].text === 'A' && byNode[5].text === 'B' && byNode[6].text === 'C', 'G12 exits are labelled A/B/C');
      ok(roads.roads.length === G12_ROADS.length, 'G12 draws every road in question.roads', { got: roads.roads.length, want: G12_ROADS.length });
      const blockedCount = G12_ROADS.filter((r) => r.blocked).length;
      ok(roads.roads.filter((r) => r.cls).length === blockedCount && roads.roads.filter((r) => r.blocked).length === blockedCount && roads.roads.filter((r) => r.rubble).length === blockedCount, 'G12 marks blocked roads with collapsed styling/rubble');
      ok(
        roads.roads.every((r) => {
          const a = byNode[r.from];
          const b = byNode[r.to];
          return r.x1 === a.x && r.y1 === a.y && r.x2 === b.x && r.y2 === b.y;
        }),
        'G12 road lines connect their contract node positions',
      );
      ok(roads.choices.join(',') === 'A,B,C' && roads.phase === 'open', 'G12 renders three exit choices during selection', roads.choices);
      await page.click('.pg-choice[data-choice="B"]');
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'B', 'G12 sends selected exit id B');
      await update(page, { ...g12, locked: 'B' }, SELF, START + 3200);
      const g12picked = await page.evaluate(() => [...document.querySelectorAll('.pg-road-node.is-exit')].filter((n) => n.classList.contains('is-picked')).map((n) => n.dataset.node));
      ok(g12picked.join(',') === '5', 'G12 highlights locked exit node B on road map', g12picked);
      await update(page, { ...g12, locked: 'B', results: makeResults('G12', 'B'), answer: 'B' }, SELF, g12.deadlineMs);
      ok((await textOf(page, '.pg-answer')) === '正确答案：出口 B', 'G12 results reveal the contract answer label');
      await reset(page);
    }

    console.log('\n[7] spectator mode: choices disabled, explicit label, no sends, results still visible');
    {
      let g = makeGame('G03', { id: 'evt-spectator' });
      await update(page, g, 'viewer-9', START + 3000);
      const spec = await page.evaluate(() => ({
        badge: document.querySelector('.pg-role-badge')?.textContent,
        dataSpectator: document.querySelector('.pg-panel')?.dataset.spectator,
        disabled: [...document.querySelectorAll('.pg-choice')].every((b) => b.disabled),
        status: document.querySelector('.pg-status')?.textContent,
        selfChip: document.querySelector('.pg-rost.is-self')?.dataset.player ?? null,
      }));
      ok(spec.badge === '观战中' && spec.dataSpectator === 'true' && spec.disabled, 'spectator sees 观战中 and disabled choices', spec);
      ok(spec.status.includes('观战中') && spec.selfChip === null, 'spectator status and roster do not claim a player seat', spec);
      await page.evaluate(() => {
        document.querySelector('.pg-choice')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      await page.keyboard.press('1');
      ok((await actionsOf(page)).length === 0, 'spectator cannot send answers by mouse or keyboard');
      g = { ...g, results: makeResults('G03', 'A'), answer: 'A' };
      await update(page, g, 'viewer-9', DEADLINE);
      const specRes = await page.evaluate(() => ({
        cards: document.querySelectorAll('.pg-result').length,
        selfCards: document.querySelectorAll('.pg-result.is-self').length,
        answer: document.querySelector('.pg-answer')?.textContent,
      }));
      ok(specRes.cards === 8 && specRes.selfCards === 0 && specRes.answer === '正确答案：A', 'spectator can view full 8-player results without self highlight', specRes);
      await reset(page);
    }

    console.log('\n[8] reconnect catch-up: already locked, mid-results, hide/show reset, duplicate results ignored');
    {
      const g = makeGame('G02', { id: 'evt-reconnect' });
      const lockedGame = { ...g, locked: 'A' };
      await update(page, lockedGame, SELF, START + 3200);
      const recLocked = await page.evaluate(() => ({
        status: document.querySelector('.pg-status')?.textContent,
        selected: document.querySelector('.pg-choice[data-choice="A"]')?.classList.contains('is-locked'),
        disabled: [...document.querySelectorAll('.pg-choice')].every((b) => b.disabled),
      }));
      ok(recLocked.selected && recLocked.disabled && recLocked.status === '已锁定：苹果', 'reconnect during open catches up server-locked choice', recLocked);
      ok((await actionsOf(page)).length === 0, 'locked reconnect does not resend');

      const withResults = { ...lockedGame, results: makeResults('G02', 'A'), answer: 'A' };
      await update(page, withResults, SELF, DEADLINE + 500);
      await update(page, { ...withResults, results: makeResults('G02', 'A') }, SELF, DEADLINE + 700);
      const cards = await countOf(page, '.pg-result');
      ok(cards === 8, 'results rendered exactly 8 cards with no duplicates after repeated snapshots', cards);

      await reset(page);
      await update(page, withResults, SELF, DEADLINE + 900);
      ok((await countOf(page, '.pg-result')) === 8 && (await textOf(page, '.pg-answer')) === '正确答案：苹果', 'reconnect straight into results shows reveal state immediately');

      // Pending from an old game session is cleared after hide/reconnect if server has no lock.
      await reset(page);
      const openGame = makeGame('G02', { id: 'evt-reconnect-pending' });
      await update(page, openGame, SELF, START + 3000);
      await page.click('.pg-choice[data-choice="A"]');
      ok((await actionsOf(page)).length === 1, 'pre-reconnect click sends one answer');
      await update(page, openGame, SELF, OPEN + 700);
      ok(await page.locator('.pg-choice[data-choice="C"]').isEnabled(), 'missing acknowledgement permits retry before deadline');
      await reset(page);
      await update(page, openGame, SELF, START + 3200);
      await clearActions(page);
      await page.click('.pg-choice[data-choice="C"]');
      const acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'C', 'after hide/reconnect without server lock, a fresh valid selection can be sent', acts);
      await reset(page);
    }

    console.log('\n[9] keyboard controls: digits, arrows + Enter, Escape does not close');
    {
      const g = makeGame('G02', { id: 'evt-keyboard' });
      await update(page, g, SELF, START + 3000);
      await page.keyboard.press('Escape');
      ok((await page.evaluate(() => getComputedStyle(document.querySelector('.party-game-layer')).display)) !== 'none', 'Escape never closes the reveal/selection overlay');
      await page.keyboard.press('Tab');
      const focus1 = await page.evaluate(() => document.activeElement?.dataset?.choice ?? null);
      ok(focus1 === 'A', 'Tab moves focus into the first choice button', focus1);
      await page.keyboard.press('ArrowRight');
      const focus2 = await page.evaluate(() => document.activeElement?.dataset?.choice ?? null);
      ok(focus2 === 'B', 'ArrowRight moves focus to next choice', focus2);
      await page.keyboard.press('ArrowLeft');
      const focus3 = await page.evaluate(() => document.activeElement?.dataset?.choice ?? null);
      ok(focus3 === 'A', 'ArrowLeft moves focus back', focus3);
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      await sleep(30);
      let acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'B', 'Enter activates focused choice via keyboard', acts);

      await reset(page);
      const g2 = makeGame('G02', { id: 'evt-keyboard2' });
      await update(page, g2, SELF, START + 3000);
      await page.keyboard.press('3');
      await sleep(30);
      acts = await actionsOf(page);
      ok(acts.length === 1 && acts[0].choice === 'C', 'number key 3 selects the third choice', acts);
      await page.keyboard.press('1');
      ok((await actionsOf(page)).length === 1, 'locked game ignores further number keys');
      await reset(page);
    }

    console.log('\n[10] no HTML injection from server strings');
    {
      const xssGame = makeGame('G02', {
        id: 'evt-xss',
        players: PLAYERS.map((p, i) => (i === 0 ? { ...p, name: '<img src=x onerror="window.__partyXss=1">' } : p)),
        question: {
          title: '<img src=x onerror="window.__partyXss=2">',
          prompt: '<script>window.__partyXss=3</script>',
          choices: [
            { id: 'A', label: '<b>粗体</b>' },
            { id: 'B', label: '<img src=x onerror="window.__partyXss=4">' },
            { id: 'C', label: '正常' },
            { id: 'D', label: '安全' },
          ],
        },
      });
      await update(page, xssGame, SELF, START + 3000);
      await sleep(120);
      const xssOpen = await page.evaluate(() => {
        const layer = document.querySelector('.party-game-layer');
        return {
          flag: window.__partyXss,
          imgs: layer.querySelectorAll('img,script,b').length,
          titleText: document.querySelector('.pg-q-title')?.textContent,
          promptText: document.querySelector('.pg-q-text')?.textContent,
          choiceText: document.querySelector('.pg-choice[data-choice="B"]')?.textContent,
          rosterTitle: document.querySelector('.pg-rost')?.title,
        };
      });
      ok(xssOpen.flag === undefined && xssOpen.imgs === 0, 'server labels/names are never interpreted as HTML', xssOpen);
      ok(xssOpen.titleText.includes('<img') && xssOpen.promptText.includes('<script>') && xssOpen.choiceText.includes('<img') && xssOpen.rosterTitle.includes('<img'), 'malicious strings are displayed literally as text');
      await update(page, { ...xssGame, results: makeResults('G02', 'A'), answer: 'A' }, SELF, DEADLINE);
      await sleep(100);
      const xssRes = await page.evaluate(() => {
        const layer = document.querySelector('.party-game-layer');
        return {
          flag: window.__partyXss,
          imgs: layer.querySelectorAll('img,script,b').length,
          nameText: document.querySelector('.pg-result-name')?.textContent,
        };
      });
      ok(xssRes.flag === undefined && xssRes.imgs === 0 && xssRes.nameText.includes('<img'), 'result player names are rendered safely', xssRes);
      await reset(page);
    }

    ok(errors.length === 0, 'desktop flow: no page/console errors', errors.slice(0, 5));
    await context.close();
  }

  // =========================================================================
  // Suite 2: mobile portrait, small portrait and short landscape layout + touch
  // =========================================================================
  const layouts = [
    { name: 'portrait-390x844', viewport: { width: 390, height: 844 }, dpr: 2, touch: true, mobile: true },
    { name: 'portrait-360x640', viewport: { width: 360, height: 640 }, dpr: 2, touch: true, mobile: true },
    { name: 'landscape-844x390', viewport: { width: 844, height: 390 }, dpr: 2, touch: true, mobile: true },
  ];

  for (const layout of layouts) {
    console.log(`\n[11] responsive layout: ${layout.name}`);
    const { context, page, errors } = await openPage(layout.viewport, {
      dpr: layout.dpr,
      hasTouch: layout.touch,
      isMobile: layout.mobile,
    });
    const scenarios = [
      { label: 'G02-open', game: makeGame('G02'), now: START + 3000 },
      { label: 'G05-open', game: makeGame('G05', { question: { items: ['路灯', '邮筒', '', '消防栓', '电话亭', '垃圾桶'] } }), now: START + 3000 },
      { label: 'G06-open', game: makeGame('G06'), now: START + 3000 },
      { label: 'G07-swap', game: makeGame('G07'), now: START + 1000 + (2500 / 3) * 0.8 },
      { label: 'G07-open', game: makeGame('G07'), now: START + 4000 },
      { label: 'G08-open', game: makeGame('G08'), now: START + 3000 },
      { label: 'G09-open', game: makeGame('G09'), now: START + 3000 },
      { label: 'G11-open', game: makeGame('G11'), now: START + 3000 },
      { label: 'G12-open', game: makeGame('G12'), now: START + 3000 },
      { label: 'G02-results', game: { ...makeGame('G02'), results: makeResults('G02', 'A'), answer: 'A' }, now: DEADLINE + 100 },
      { label: 'G01-results', game: { ...makeGame('G01'), results: makeResults('G01') }, now: START + 2000 },
      { label: 'G08-results', game: { ...makeGame('G08'), results: makeResults('G08'), answer: 'B' }, now: DEADLINE + 100 },
      { label: 'G02-cancelled', game: { ...makeGame('G02'), cancelled: true }, now: START + 3000 },
    ];
    for (const sc of scenarios) {
      await reset(page);
      await update(page, sc.game, SELF, sc.now);
      await sleep(340);
      const geo = await page.evaluate(() => {
        const layer = document.querySelector('.party-game-layer');
        const panel = document.querySelector('.pg-panel');
        const stage = document.querySelector('.pg-stage');
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        const pr = rect(panel);
        const sr = rect(stage);
        const buttons = [...document.querySelectorAll('.pg-choice')].map((b) => {
          const r = b.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, disabled: b.disabled };
        });
        const cards = [...document.querySelectorAll('.pg-result')].map((c) => {
          const r = c.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        });
        return {
          viewport: { width: innerWidth, height: innerHeight },
          docScrollW: document.documentElement.scrollWidth,
          layerDisplay: getComputedStyle(layer).display,
          panel: pr,
          stage: sr,
          stageScrollW: stage.scrollWidth,
          stageClientW: stage.clientWidth,
          stageScrollH: stage.scrollHeight,
          stageClientH: stage.clientHeight,
          panelScrollW: panel.scrollWidth,
          panelClientW: panel.clientWidth,
          buttons,
          cards,
          overflowX: getComputedStyle(panel).overflowX,
          toastVisible: Boolean(document.querySelector('#toast:not(.is-hidden)')),
        };
      });
      ok(geo.layerDisplay !== 'none', `${layout.name} ${sc.label}: overlay visible`);
      ok(geo.panel.left >= -1 && geo.panel.top >= -1 && geo.panel.right <= geo.viewport.width + 1 && geo.panel.bottom <= geo.viewport.height + 1, `${layout.name} ${sc.label}: panel fits inside viewport`, geo.panel);
      ok(geo.docScrollW <= geo.viewport.width && geo.panelScrollW <= geo.panelClientW + 1 && geo.stageScrollW <= geo.stageClientW + 1, `${layout.name} ${sc.label}: no horizontal overflow`, { doc: geo.docScrollW, panel: [geo.panelScrollW, geo.panelClientW], stage: [geo.stageScrollW, geo.stageClientW] });
      ok(geo.stageScrollH <= geo.stageClientH + 2, `${layout.name} ${sc.label}: content fits without hidden vertical scrolling`, { scrollH: geo.stageScrollH, clientH: geo.stageClientH });
      for (const b of geo.buttons) {
        ok(b.left >= -1 && b.right <= geo.viewport.width + 1 && b.top >= -1 && b.bottom <= geo.viewport.height + 1, `${layout.name} ${sc.label}: choice button inside viewport`, b);
        ok(b.height >= 39.5 && b.width >= 39, `${layout.name} ${sc.label}: touch target at least 40px`, { w: b.width, h: b.height });
      }
      for (const c of geo.cards) {
        ok(c.left >= -1 && c.right <= geo.viewport.width + 1 && c.top >= -1 && c.bottom <= geo.viewport.height + 1, `${layout.name} ${sc.label}: result card inside viewport`, c);
      }
      if (layout.name === 'portrait-390x844' && ['G02-open', 'G06-open', 'G08-open', 'G12-open', 'G02-results', 'G01-results'].includes(sc.label)) {
        await screenshot(page, `${layout.name}-${sc.label}.png`);
      }
      if (layout.name === 'landscape-844x390' && ['G02-open', 'G06-open', 'G12-open', 'G02-results'].includes(sc.label)) {
        await screenshot(page, `${layout.name}-${sc.label}.png`);
      }
    }

    // Touch interaction on mobile portrait and short landscape.
    console.log(`  touch tap: ${layout.name}`);
    await reset(page);
    const touchGame = makeGame('G02', { id: `evt-touch-${layout.name}` });
    await update(page, touchGame, SELF, START + 3000);
    await sleep(340);
    const box = await page.locator('.pg-choice[data-choice="D"]').boundingBox();
    ok(box && box.width >= 40 && box.height >= 40, `${layout.name}: choice D has usable touch box`, box);
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(40);
    let touchActs = await actionsOf(page);
    ok(touchActs.length === 1 && touchActs[0].choice === 'D', `${layout.name}: touch tap sends exactly one answer`, touchActs);
    await reset(page);
    const touchGame2 = makeGame('G12', { id: `evt-touch-g12-${layout.name}` });
    await update(page, touchGame2, SELF, START + 3000);
    await sleep(340);
    const box2 = await page.locator('.pg-choice[data-choice="B"]').boundingBox();
    await page.touchscreen.tap(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await sleep(40);
    touchActs = await actionsOf(page);
    ok(touchActs.length === 1 && touchActs[0].choice === 'B', `${layout.name}: touch tap works on G12 exit button`, touchActs);

    // Mobile keyboard shortcut also works on mobile viewport.
    await reset(page);
    const kbGame = makeGame('G03', { id: `evt-kb-${layout.name}` });
    await update(page, kbGame, SELF, START + 3000);
    await page.keyboard.press('1');
    await sleep(20);
    touchActs = await actionsOf(page);
    ok(touchActs.length === 1 && touchActs[0].choice === 'A', `${layout.name}: keyboard digit still works on mobile viewport`, touchActs);

    // viewport resize/orientation change while open should keep panel in view.
    await reset(page);
    const resizeGame = makeGame('G08', { id: `evt-resize-${layout.name}` });
    await update(page, resizeGame, SELF, START + 3000);
    const r = await page.evaluate(() => {
      const p = document.querySelector('.pg-panel').getBoundingClientRect();
      return { left: p.left, top: p.top, right: p.right, bottom: p.bottom, w: innerWidth, h: innerHeight };
    });
    ok(r.left >= -1 && r.top >= -1 && r.right <= r.w + 1 && r.bottom <= r.h + 1, `${layout.name}: G08 panel stays in viewport`, r);

    ok(errors.length === 0, `${layout.name}: no page/console errors`, errors.slice(0, 5));
    await context.close();
  }

  // =========================================================================
  // Suite 3: desktop mouse click already covered; check no pointer leaks to #game
  // =========================================================================
  console.log('\n[12] overlay blocks pointer/keyboard input from reaching the game');
  {
    const { context, page, errors } = await openPage({ width: 1280, height: 800 }, { dpr: 1 });
    await page.evaluate(() => {
      window.__leaks = { click: 0, pointerdown: 0, keydown: 0 };
      const canvas = document.getElementById('game');
      canvas.addEventListener('click', () => (window.__leaks.click += 1));
      canvas.addEventListener('pointerdown', () => (window.__leaks.pointerdown += 1));
      window.addEventListener('keydown', (e) => {
        if (e.key === 'w' || e.key === 'ArrowLeft' || e.key === '1') window.__leaks.keydown += 1;
      });
    });
    const g = makeGame('G02', { id: 'evt-leak' });
    await update(page, g, SELF, START + 3000);
    await page.mouse.click(640, 400);
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('1');
    await sleep(30);
    const leaks = await page.evaluate(() => window.__leaks);
    ok(leaks.click === 0 && leaks.pointerdown === 0, 'overlay swallows pointer/mouse clicks so the game canvas is not clicked', leaks);
    ok(leaks.keydown === 0, 'overlay captures handled keyboard controls before window game listeners', leaks);
    await reset(page);
    ok(errors.length === 0, 'input blocking flow: no page/console errors', errors.slice(0, 5));
    await context.close();
  }

  console.log(`\nPARTY GAME UI PASS — ${passed} checks`);
} catch (err) {
  console.error('\nPARTY GAME UI FAIL');
  console.error(err?.stack || err);
  process.exitCode = 1;
} finally {
  await browser.close();
  await vite.close();
}
