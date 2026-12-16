// npm run build, then cd server && node --import tsx test/party-e2e.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { GameServer } from '../src/server.ts';
import { PartyDirector } from '../src/party.ts';

process.env.DIST_DIR = fileURLToPath(new URL('../../dist', import.meta.url));
process.env.BALANCE_RECORD_DIR = 'off';
const OUT_DIR = process.env.PARTY_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'party-e2e-'));
fs.mkdirSync(OUT_DIR, { recursive: true });
const server = new GameServer();
let browser;
const errors = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function recordG01() {
  return new Promise(resolve => {
    const samples = [];
    const started = performance.now();
    let firstSettledAt = 0;
    let lastDigestAt = -Infinity;
    let lastDigest = 0;
    let lastOpaque = 0;
    const readSample = () => {
      const panel = document.querySelector('.pg-panel');
      const scene = document.querySelector('.pg-dice-scene');
      const readout = document.querySelector('.pg-dice-readout');
      const note = document.querySelector('.pg-dice-note');
      const canvas = document.querySelector('.pg-dice-canvas');
      const layer = document.querySelector('.party-game-layer');
      const now = performance.now();
      if (canvas && canvas.width > 0 && canvas.height > 0 && now - lastDigestAt >= 80) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let h = 2166136261 >>> 0;
          let opaque = 0;
          for (let i = 0; i < data.length; i += 97) {
            h ^= data[i];
            h = Math.imul(h, 16777619);
            if (data[i + 3] > 0) opaque += 1;
          }
          lastDigest = h >>> 0;
          lastOpaque = opaque;
          lastDigestAt = now;
        }
      }
      const resultCards = [...document.querySelectorAll('.pg-result')];
      const isVisible = node => {
        if (!node) return false;
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      return {
        t: Math.round(now - started),
        game: panel?.dataset.game ?? '',
        phase: panel?.dataset.phase ?? '',
        title: document.querySelector('.pg-title')?.textContent?.trim() ?? '',
        clockText: document.querySelector('.pg-clock-text')?.textContent?.trim() ?? '',
        statusText: document.querySelector('.pg-status')?.textContent?.trim() ?? '',
        sceneState: scene?.dataset.state ?? '',
        sceneMode: scene?.dataset.mode ?? '',
        values: scene?.hasAttribute('data-values') ? scene.dataset.values : null,
        total: scene?.hasAttribute('data-total') ? scene.dataset.total : null,
        follow: scene?.getAttribute('data-follow') ?? null,
        followSelf: scene?.getAttribute('data-follow-self') ?? null,
        noteText: (note?.textContent ?? '').trim(),
        noteHidden: note ? note.hidden : null,
        readoutHidden: readout ? readout.hidden : null,
        readoutText: (readout?.textContent ?? '').replace(/\s+/g, ''),
        readoutLabel: document.querySelector('.pg-dice-follow')?.textContent?.trim() ?? '',
        readoutFaces: [...document.querySelectorAll('.pg-dice-val')].map(el => Number(el.dataset.face)),
        readoutTotal: document.querySelector('.pg-dice-total')?.textContent?.trim() ?? '',
        dice: [...document.querySelectorAll('.pg-die')].map(el => {
          const r = el.getBoundingClientRect();
          return {
            face: Number(el.dataset.face),
            topFace: Number(el.dataset.topFace),
            settled: el.dataset.settled,
            q: el.dataset.q ?? '',
            x: Number(el.dataset.x),
            y: Number(el.dataset.y),
            z: Number(el.dataset.z),
            aria: el.getAttribute('aria-label'),
            text: (el.textContent ?? '').trim(),
            rect: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
          };
        }),
        waitingDice: document.querySelectorAll('.pg-die.is-waiting').length,
        controls: layer
          ? layer.querySelectorAll('button, select, input, [data-choice], [role="radio"], [role="option"]').length
          : 0,
        resultsWrap: Boolean(document.querySelector('.pg-results-wrap')),
        visibleCards: resultCards.filter(isVisible).length,
        resultPoints: document.querySelectorAll('.pg-result-value, .pg-result-total, .pg-result-delta').length,
        resultBadges: document.querySelectorAll('.pg-result-badge').length,
        wonCards: document.querySelectorAll('.pg-result[data-won]').length,
        cards: resultCards.map(card => ({
          playerId: card.dataset.player,
          self: card.dataset.self === 'true',
          won: card.dataset.won ?? '',
          badge: card.querySelector('.pg-result-badge')?.textContent?.trim() ?? '',
          delta: card.dataset.delta ?? '',
          deltaText: card.querySelector('.pg-result-delta')?.textContent?.trim() ?? '',
          dice: [...card.querySelectorAll('.pg-mini-die')].map(die => Number(die.dataset.face)),
          total: card.dataset.total ?? '',
        })),
        canvasW: canvas?.width ?? 0,
        canvasH: canvas?.height ?? 0,
        digest: lastDigest,
        opaquePixels: lastOpaque,
      };
    };
    const tick = () => {
      const now = performance.now();
      if (document.querySelector('.pg-panel')?.dataset.game !== 'G01') {
        if (firstSettledAt || now - started > 5200) {
          resolve({ samples, timedOut: !firstSettledAt });
        } else {
          requestAnimationFrame(tick);
        }
        return;
      }
      const sample = readSample();
      samples.push(sample);
      if (sample.sceneState === 'settled' && sample.values !== null && sample.total !== null) {
        if (!firstSettledAt) firstSettledAt = now;
        if (now - firstSettledAt >= 300) {
          resolve({ samples, timedOut: false });
          return;
        }
      }
      if (now - started > 5200) {
        resolve({ samples, timedOut: true });
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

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
    const next = typeof random === 'function' ? random : () => random;
    const director = room.party = new PartyDirector(match, next);
    director.markers = [{ kind, id: kind, x: host.x, z: host.z, expiresTick: match.tick + 100 }];
    return director;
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
  await b.screenshot({ path: path.join(OUT_DIR, 'poll.png') });
  const askingAt = match.tick;
  await options.last().tap();
  const banner = a.locator('.fun-broadcast');
  await banner.waitFor();
  await a.screenshot({ path: path.join(OUT_DIR, 'banner.png') });
  assert.equal(await banner.textContent(), '“山竹”玩家觉得原神不牛逼。');
  assert.equal(await b.locator('.fun-poll').isVisible(), false);
  await banner.waitFor({ state: 'hidden' });
  assert.ok(match.tick >= askingAt + 79);
  assert.equal(host.score, 2030);
  assert.equal(guest.score, 1970);

  // G01 real dual-client round: server picks G01 at the real pickup, both clients see
  // their own authoritative dice roll/settle without any game-type or roll selection.
  const selfIds = await both(p => p.evaluate(() => window.__game.online.getAuthoritativeView().you.playerId));
  assert.equal(new Set(selfIds).size, 2);
  const beforeG01Scores = new Map([host, guest].map(seat => [seat.playerId, seat.score]));
  // Constructor: schedule slot, no penalty, poll timer; pickup: game pick; dice for both seats; next slot.
  const g01Random = [0.99, 0.50, 0.50, 0.01, 0.05, 0.22, 0.40, 0.90, 0.75, 0.60, 0.50];
  pickup('game', () => g01Random.shift() ?? 0.5);
  await both(p => p.locator('.pg-panel[data-game="G01"]').waitFor());
  assert.equal(room.party.paused, true);
  const g01FrozenTick = match.tick;
  const g01View = room.party.view(host.playerId, Date.now()).game;
  assert.equal(g01View.game, 'G01');
  assert.equal(g01View.question.choices.length, 0);
  assert.equal(room.party.view(guest.playerId, Date.now()).game.game, 'G01');

  const recordingsPromise = Promise.all(pages.map(p => p.evaluate(recordG01)));
  await both(p => p.waitForFunction(() => document.querySelector('.pg-dice-scene')?.dataset.state === 'rolling'));
  await sleep(550);
  await Promise.all([
    a.screenshot({ path: path.join(OUT_DIR, 'g01-rolling-desktop.png') }),
    b.screenshot({ path: path.join(OUT_DIR, 'g01-rolling-mobile.png') }),
  ]);
  await both(p => p.waitForFunction(() => {
    const panel = document.querySelector('.pg-panel');
    return panel?.dataset.game === 'G01' && panel.dataset.phase === 'results';
  }));
  const settledServerView = room.party.view(host.playerId, Date.now()).game;
  assert.equal(settledServerView.game, 'G01');
  assert.ok(Array.isArray(settledServerView.results), 'server has settled G01 results when clients reveal');
  const serverResults = settledServerView.results.map(result => ({
    ...result,
    ...(result.dice ? { dice: [...result.dice] } : {}),
  }));
  assert.equal(room.party.paused, true);
  assert.equal(match.tick, g01FrozenTick);
  await both(p => p.waitForFunction(() => document.querySelector('.pg-dice-scene')?.dataset.state === 'settled'));
  await Promise.all([
    a.screenshot({ path: path.join(OUT_DIR, 'g01-settled-desktop.png') }),
    b.screenshot({ path: path.join(OUT_DIR, 'g01-settled-mobile.png') }),
  ]);
  const recordings = await recordingsPromise;

  const byPlayer = new Map(serverResults.map(result => [result.playerId, result]));
  assert.deepEqual([...byPlayer.keys()].sort(), [host.playerId, guest.playerId].sort());
  for (const playerId of byPlayer.keys()) {
    const result = byPlayer.get(playerId);
    assert.ok(Array.isArray(result.dice) && result.dice.length === 3, 'server rolled three dice per player');
    assert.ok(result.dice.every(face => Number.isInteger(face) && face >= 1 && face <= 6));
    assert.equal(result.choice, undefined);
  }
  assert.notEqual(byPlayer.get(host.playerId).dice.join(','), byPlayer.get(guest.playerId).dice.join(','));
  assert.ok(serverResults.some(result => result.won) && serverResults.some(result => !result.won));
  assert.equal(serverResults.reduce((sum, result) => sum + result.delta, 0), 0);

  for (let i = 0; i < pages.length; i++) {
    const label = i === 0 ? 'desktop' : 'mobile';
    const selfId = selfIds[i];
    const own = byPlayer.get(selfId);
    const other = byPlayer.get(selfIds[1 - i]);
    assert.ok(own?.dice?.length === 3);
    const expectedDice = own.dice;
    const expectedTotal = expectedDice.reduce((sum, face) => sum + face, 0);
    const recording = recordings[i];
    assert.equal(recording.timedOut, false, `${label}: G01 recording reached settled state`);
    const samples = recording.samples;
    assert.ok(samples.length >= 8, `${label}: collected live samples`);
    assert.ok(samples.every(sample => sample.game === 'G01' && sample.title === '三枚六面骰'), `${label}: G01 title throughout`);
    assert.ok(samples.every(sample => sample.controls === 0), `${label}: no game-type, choice or manual-roll controls rendered`);
    assert.ok(samples.every(sample => sample.dice.length === 3 && sample.waitingDice === 0), `${label}: always three real dice`);
    assert.ok(samples.every(sample => sample.dice.every((die, index) =>
      die.face >= 1 && die.face <= 6 && die.topFace === die.face && die.text === '' &&
      die.aria === `骰子 ${index + 1}：${die.face} 点`)), `${label}: three dice keep real top faces and point labels`);

    const rolling = samples.filter(sample => sample.sceneState === 'rolling');
    assert.ok(rolling.length >= 5, `${label}: sampled the rolling phase`);
    const facesSeen = new Set(rolling.flatMap(sample => sample.dice.map(die => die.face)));
    assert.ok(facesSeen.size >= 3, `${label}: dice visibly tumble through multiple faces`);
    const travel = [0, 1, 2].map(index => {
      const points = rolling.map(sample => sample.dice[index].rect);
      let total = 0;
      let maxFromFirst = 0;
      for (let k = 1; k < points.length; k++) {
        total += Math.hypot(points[k].x - points[k - 1].x, points[k].y - points[k - 1].y);
        maxFromFirst = Math.max(maxFromFirst, Math.hypot(points[k].x - points[0].x, points[k].y - points[0].y));
      }
      const orientations = new Set(rolling.map(sample => sample.dice[index].q)).size;
      return { total, maxFromFirst, orientations };
    });
    assert.ok(travel.every(item => item.maxFromFirst >= 8 && item.total >= 16), `${label}: all three dice move visibly while rolling`, travel);
    assert.ok(travel.every(item => item.orientations >= 3), `${label}: all three dice tumble in 3D while rolling`, travel);
    const rollingDigests = new Set(rolling.map(sample => sample.digest));
    assert.ok(rollingDigests.size >= 3, `${label}: painted dice canvas changes continuously while rolling`);
    assert.ok(rolling.every(sample => sample.values === null && sample.total === null && sample.readoutHidden === true && sample.follow === null),
      `${label}: rolling hides results and followed player`);

    const settling = samples.filter(sample => sample.sceneState === 'settling');
    assert.ok(settling.length >= 2, `${label}: sampled the settling transition`);
    assert.ok(settling.every(sample =>
      sample.phase === 'closed' &&
      sample.sceneMode === 'stage' &&
      sample.resultsWrap === false &&
      sample.cards.length === 0 &&
      sample.visibleCards === 0 &&
      sample.resultPoints === 0 &&
      sample.resultBadges === 0 &&
      sample.wonCards === 0 &&
      sample.statusText === '等待揭晓…' &&
      sample.clockText === '即将揭晓' &&
      sample.noteText === '停稳中…' &&
      sample.readoutHidden === true &&
      sample.values === null &&
      sample.total === null),
      `${label}: final values, ranking cards, result points, win/loss and ended copy stay hidden while dice settle`);
    const settlingPoses = new Set(settling.map(sample => JSON.stringify(sample.dice.map(die => [die.x, die.y, die.z, die.q]))));
    assert.ok(settlingPoses.size >= 2, `${label}: all three dice keep moving during the settle`);

    const settled = samples.filter(sample => sample.sceneState === 'settled');
    assert.ok(settled.length >= 4, `${label}: observed stable settled frames`);
    const firstSettled = settled[0];
    assert.equal(firstSettled.phase, 'results', `${label}: results reveal immediately on the first settled frame`);
    assert.equal(firstSettled.sceneMode, 'showcase', `${label}: settled scene switches straight to showcase`);
    assert.equal(firstSettled.resultsWrap, true, `${label}: results wrap is visible as soon as dice stop`);
    assert.equal(firstSettled.visibleCards, 2, `${label}: both result cards visible as soon as dice stop`);
    assert.ok(firstSettled.resultPoints > 0 && firstSettled.resultBadges === 2 && firstSettled.wonCards === 2,
      `${label}: result points and win/loss marks appear as soon as dice stop`);
    assert.equal(firstSettled.statusText, '本局结束', `${label}: ended status appears as soon as dice stop`);
    assert.equal(firstSettled.clockText, '结果揭晓', `${label}: reveal clock appears as soon as dice stop`);
    assert.ok(settled.every(sample => sample.phase === 'results' && sample.sceneMode === 'showcase' && sample.resultsWrap === true && sample.cards.length === 2),
      `${label}: every settled frame stays in results`);
    const settledPoses = new Set(settled.map(sample => JSON.stringify(sample.dice.map(die => [die.face, die.topFace, die.settled, die.x, die.y, die.z, die.q]))));
    assert.equal(settledPoses.size, 1, `${label}: all three dice come to a complete stop`);
    const final = samples[samples.length - 1];
    assert.equal(final.phase, 'results');
    assert.equal(final.statusText, '本局结束', `${label}: final status reports the round ended`);
    assert.equal(final.clockText, '结果揭晓', `${label}: final clock reports results revealed`);
    assert.equal(final.resultsWrap, true);
    assert.equal(final.visibleCards, 2);
    assert.ok(final.resultPoints > 0 && final.resultBadges === 2 && final.wonCards === 2,
      `${label}: final results show points and win/loss marks`);
    assert.ok(final.cards.every(card => (card.won === 'true' || card.won === 'false') && (card.badge === '胜' || card.badge === '负') && card.deltaText !== ''),
      `${label}: each final card shows win/loss and score delta`);
    assert.ok(final.cards.some(card => card.won === 'true') && final.cards.some(card => card.won === 'false'),
      `${label}: final cards distinguish winner and loser`);
    assert.ok(final.dice.every(die => die.settled === 'true' && die.face === die.topFace), `${label}: final dice are flagged settled`);
    assert.deepEqual(final.dice.map(die => die.face), expectedDice, `${label}: final visible 3D faces match own server dice`);
    assert.deepEqual(final.readoutFaces, expectedDice, `${label}: readout shows own authoritative dice`);
    assert.equal(final.readoutLabel, '你的点数', `${label}: readout is labeled as own dice`);
    assert.equal(final.readoutHidden, false);
    assert.equal(final.readoutTotal, String(expectedTotal), `${label}: readout total matches own server dice`);
    assert.ok(final.readoutText.includes('你的点数') && final.readoutText.includes(String(expectedTotal)));
    assert.equal(final.values, expectedDice.join(','), `${label}: settled scene values match own server dice`);
    assert.equal(final.total, String(expectedTotal), `${label}: settled scene total matches own server dice`);
    assert.equal(final.follow, selfId, `${label}: settled scene follows self`);
    assert.equal(final.followSelf, 'true', `${label}: settled scene marks self`);
    assert.ok(final.canvasW > 0 && final.canvasH > 0 && final.opaquePixels > 400, `${label}: settled 3D canvas is visibly painted`);
    assert.equal(final.cards.length, 2, `${label}: results list both players`);
    const selfCard = final.cards.find(card => card.playerId === selfId);
    const otherCard = final.cards.find(card => card.playerId === selfIds[1 - i]);
    assert.ok(selfCard?.self && otherCard && !otherCard.self, `${label}: self card is highlighted`);
    assert.deepEqual(selfCard.dice, expectedDice, `${label}: own result card matches server dice`);
    assert.equal(selfCard.total, String(expectedTotal), `${label}: own result card total matches`);
    assert.deepEqual(otherCard.dice, other.dice, `${label}: opponent result card matches server dice`);
    assert.deepEqual(final.dice.map(die => die.face).join(','), expectedDice.join(','));
    assert.notEqual(expectedDice.join(','), other.dice.join(','), `${label}: own dice are distinguishable from other player's dice`);
  }

  for (const shot of ['g01-rolling-desktop.png', 'g01-rolling-mobile.png', 'g01-settled-desktop.png', 'g01-settled-mobile.png']) {
    assert.ok(fs.statSync(path.join(OUT_DIR, shot)).size > 5000, `saved real screenshot ${shot}`);
  }

  await both(p => p.waitForFunction(tick => !document.querySelector('[data-game="G01"]') && window.__game.online.getAuthoritativeView().tick > tick, g01FrozenTick));
  assert.equal(room.party.paused, false);
  for (const seat of [host, guest]) {
    const result = byPlayer.get(seat.playerId);
    assert.equal(seat.score, beforeG01Scores.get(seat.playerId) + result.delta, 'G01 score delta applied after resume');
  }
  assert.equal(await a.locator('.party-game-layer').isVisible(), false);
  assert.equal(await b.locator('.party-game-layer').isVisible(), false);
  assert.deepEqual(errors, []);
  console.log(`Party E2E screenshots: ${OUT_DIR}`);
  console.log('Party E2E PASS: desktop + touch, manual targeting, disguise, secret answers, scoring, resume, private fun poll and G01 dual-client authoritative dice');
} finally {
  if (errors.length) console.error(errors);
  await browser?.close();
  await server.close();
}
