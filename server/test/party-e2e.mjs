// npm run build, then cd server && node --import tsx test/party-e2e.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { GameServer } from '../src/server.ts';
import { PartyDirector } from '../src/party.ts';

process.env.DIST_DIR = fileURLToPath(new URL('../../dist', import.meta.url));
const server = new GameServer();
let browser;
const errors = [];
try {
  const { port } = await server.listen(0, '127.0.0.1');
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--enable-webgl', '--enable-unsafe-swiftshader', '--mute-audio'],
  });
  const pages = await Promise.all(['柚子', '山竹'].map(async (name, i) => {
    const page = await browser.newPage({
      viewport: i ? { width: 390, height: 705 } : { width: 960, height: 640 },
      hasTouch: !!i, isMobile: !!i,
    });
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/?quality=low`);
    await page.waitForFunction(() => window.__game?.online != null);
    await page.evaluate(name => {
      const o = window.__game.online;
      o.updateProfile({ ...o.getViewState().profile, name });
    }, name);
    return page;
  }));
  const [a, b] = pages;
  const both = fn => Promise.all(pages.map(fn));
  await a.evaluate(() => window.__game.online.createRoom());
  const code = await (await a.waitForFunction(() => window.__game.online.getViewState().room?.code)).jsonValue();
  await b.evaluate(code => window.__game.online.joinRoom(code), code);
  await both(p => p.waitForFunction(() => window.__game.online.getViewState().room?.members.length === 2));
  await both(p => p.evaluate(() => window.__game.online.setReady(true)));
  await a.waitForFunction(() => window.__game.online.getViewState().room.members.every(m => m.ready));
  await a.evaluate(() => window.__game.online.startGame());
  await both(p => p.waitForFunction(() => window.__game.online.getAuthoritativeView()?.phase === 'playing'));
  const room = server.getRoom(code);
  const match = room.match;
  const host = match.seats.find(s => s.playerId === room.hostId);
  const guest = match.seats.find(s => s.isHuman && s !== host);
  host.shieldUntil = guest.shieldUntil = 0;
  host.score = guest.score = 2000;
  // Place each pickup in the real server's next step. No client or deployed debug bypass.
  const pickup = (kind, random) => {
    const director = room.party = new PartyDirector(match, () => random);
    director.markers = [{ kind, id: kind, x: host.x, z: host.z, expiresTick: match.tick + 100 }];
  };
  pickup('penalty', 0.99);
  const confirm = a.locator('.pu-confirm');
  await confirm.waitFor();
  assert.ok(await confirm.isDisabled());
  assert.equal(await b.locator('.pu-confirm').isVisible(), false);
  await a.locator(`button[data-target-id="${guest.playerId}"]`).click();
  await confirm.click();
  await b.locator('.pu-effect[data-kind="P10"]').waitFor();
  assert.equal(match.penaltyState().effect.target, guest.playerId);
  const disguised = (p, id) => p.evaluate(id => window.__game.renderer.getHoleView(id).isBoxDisguised(), id);
  assert.equal(await disguised(b, host.playerId), true);
  assert.equal(await disguised(a, guest.playerId), false);
  await b.locator('.pu-effect[data-kind="P10"]').waitFor({ state: 'hidden' });
  assert.equal(await disguised(b, host.playerId), false);
  pickup('game', 0.76);
  await both(p => p.locator('[data-game="G09"][data-phase="open"]').first().waitFor());
  const frozenTick = match.tick;
  await Promise.all([a.locator('button[data-choice="rock"]').click(), b.locator('button[data-choice="scissors"]').tap()]);
  await both(p => p.locator('[data-phase="results"] [data-player][data-won="true"]').first().waitFor());
  assert.equal(match.tick, frozenTick);
  assert.equal(host.score, 2030);
  assert.equal(guest.score, 1970);
  await both(p => p.waitForFunction(tick => !document.querySelector('[data-game="G09"]') && window.__game.online.getAuthoritativeView().tick > tick, frozenTick));
  assert.equal(room.party.paused, false);
  // Force just the invitation time and the server RNG, never a client-side action.
  const random = [0, 0.5, 0, guest.index === 0 ? 0 : 0.9, 0];
  room.party = new PartyDirector(match, () => random.shift() ?? 0);
  room.party.polls.nextTick = match.tick + 1;
  const options = b.locator('.fun-options button');
  await options.first().waitFor();
  assert.equal(await a.locator('.fun-poll').isVisible(), false);
  assert.equal(await b.locator('.fun-poll strong').textContent(), '原神牛不牛逼！？');
  assert.deepEqual(await options.allTextContents(), ['牛逼', '不牛逼']);
  if (process.env.PARTY_OUT) await b.screenshot({path: `${process.env.PARTY_OUT}/poll.png`});
  const askingAt = match.tick;
  await options.last().tap();
  const banner = a.locator('.fun-broadcast');
  await banner.waitFor();
  if (process.env.PARTY_OUT) await a.screenshot({path: `${process.env.PARTY_OUT}/banner.png`});
  assert.equal(await banner.textContent(), '“山竹”玩家觉得原神不牛逼。');
  assert.equal(await b.locator('.fun-poll').isVisible(), false);
  await banner.waitFor({ state: 'hidden' });
  assert.ok(match.tick >= askingAt + 79);
  assert.equal(host.score, 2030);
  assert.equal(guest.score, 1970);
  assert.deepEqual(errors, []);
  console.log('Party E2E PASS: desktop + touch, manual targeting, disguise, secret answers, scoring, resume and private fun poll');
} finally {
  if (errors.length) console.error(errors);
  await browser?.close();
  await server.close();
}
