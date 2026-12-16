// Online audio/feedback regressions (Node, real modules through Vite SSR).
// Covers holeEat local-identity shake decisions, holeEat audio calling convention
// (victimWasSelf as second argument online), and independent local/remote eat cooldowns.
// Usage: node tests/online-feedback.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
function ok(cond, message, detail) {
  if (!cond) {
    const extra = detail === undefined ? '' : `\n  detail: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`ASSERT FAILED: ${message}${extra}`);
  }
  passed += 1;
  console.log(`  ✓ ${message}`);
}
function eq(actual, expected, message) {
  ok(actual === expected, message, { actual, expected });
}
function near(a, b, eps, message) {
  ok(Math.abs(a - b) <= eps, message, { a, b, eps });
}

// ---------------------------------------------------------------------------
// Minimal Web Audio mock so AudioEngine runs its real scheduling path.
// ---------------------------------------------------------------------------
class FakeParam {
  constructor() {
    this.value = 0;
    this.initial = null;
  }
  setValueAtTime(value, time) {
    this.value = value;
    if (this.initial === null) this.initial = { value, time };
  }
  exponentialRampToValueAtTime(value) {
    this.value = value;
  }
  cancelScheduledValues() {}
  setTargetAtTime(value) {
    this.value = value;
  }
}
class FakeNode {
  constructor(ctx) {
    this.ctx = ctx;
  }
  connect(dest) {
    return dest;
  }
  disconnect() {}
}
class FakeGain extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.gain = new FakeParam();
  }
}
class FakeOscillator extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.type = 'sine';
    this.frequency = new FakeParam();
    this.startedAt = null;
  }
  start(when) {
    this.startedAt = when;
    this.ctx.tones.push({
      type: this.type,
      freq: this.frequency.initial ? this.frequency.initial.value : this.frequency.value,
      when,
    });
  }
  stop() {}
}
class FakeBufferSource extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.buffer = null;
  }
  start(when) {
    this.ctx.noises.push({ when });
  }
  stop() {}
}
class FakeBiquadFilter extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.type = 'lowpass';
    this.frequency = new FakeParam();
    this.Q = new FakeParam();
  }
}
class FakeAudioContext {
  constructor() {
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.state = 'running';
    this.destination = new FakeNode(this);
    this.tones = [];
    this.noises = [];
    FakeAudioContext.last = this;
  }
  createGain() {
    return new FakeGain(this);
  }
  createOscillator() {
    return new FakeOscillator(this);
  }
  createBufferSource() {
    return new FakeBufferSource(this);
  }
  createBiquadFilter() {
    return new FakeBiquadFilter(this);
  }
  createBuffer(channels, length) {
    return { getChannelData: () => new Float32Array(length) };
  }
  resume() {
    return Promise.resolve();
  }
}

globalThis.window = { AudioContext: FakeAudioContext };

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
});

try {
  const feedback = await vite.ssrLoadModule('/src/game/render/holeEatFeedback.ts');
  const { AudioEngine } = await vite.ssrLoadModule('/src/game/audio.ts');

  // -------------------------------------------------------------------------
  // 1. holeEat shake decision (renderer imports this module)
  // -------------------------------------------------------------------------
  console.log('\n[1] holeEat shake by current local hole identity');
  const { holeEatShakeAmount, isOnlineRound, localHoleIdOf } = feedback;
  const ev = (eaterId, victimId, victimWasHuman) => ({ eaterId, victimId, victimWasHuman });
  const local = 'p1';

  eq(holeEatShakeAmount(ev('p1', 'p2', true), local, true), 0.16, 'online: I eat another human -> light shake (not death shake from other human flag)');
  eq(holeEatShakeAmount(ev('p2', 'p1', true), local, true), 0.32, 'online: I am eaten -> strong death shake');
  eq(holeEatShakeAmount(ev('ai_1', 'p1', true), local, true), 0.32, 'online: AI eats me -> strong death shake');
  eq(holeEatShakeAmount(ev('p1', 'ai_1', false), local, true), 0.16, 'online: I eat AI -> light shake');
  eq(holeEatShakeAmount(ev('p2', 'p3', true), local, true), 0, 'online: other human eats human -> no shake for uninvolved local player');
  eq(holeEatShakeAmount(ev('p2', 'ai_1', false), local, true), 0, 'online: other human eats AI -> no shake for uninvolved local player');
  eq(holeEatShakeAmount(ev('ai_1', 'p2', true), local, true), 0, 'online: AI eats other human -> no shake for uninvolved local player');
  eq(holeEatShakeAmount(ev('ai_1', 'ai_2', false), local, true), 0, 'online: AI eats AI -> no shake for local player');

  // Single-player original feedback must stay intact.
  eq(holeEatShakeAmount(ev('player', 'ai_pink', false), 'player', false), 0.16, 'offline: player eats AI -> light shake');
  eq(holeEatShakeAmount(ev('ai_pink', 'player', true), 'player', false), 0.32, 'offline: player eaten -> strong shake');
  eq(holeEatShakeAmount(ev('ai_pink', 'ai_mint', false), 'player', false), 0.16, 'offline: AI eats AI keeps original world light shake');

  const stateWithLocalNotFirst = { holes: [{ id: 'p2', isHuman: false }, { id: 'p9', isHuman: true }, { id: 'ai_1', isHuman: false }] };
  eq(localHoleIdOf(stateWithLocalNotFirst), 'p9', 'local hole id follows isHuman, never a hard-coded player id or first seat');
  eq(localHoleIdOf({ holes: [{ id: 'fallback', isHuman: false }] }), 'fallback', 'local hole id falls back to first hole when isHuman is absent');
  eq(isOnlineRound({ roundId: 'm_K7M2QX_1' }), true, 'server matchId is detected as online round');
  eq(isOnlineRound({ roundId: 'local-12' }), false, 'local-* roundId is detected as single-player round');

  // -------------------------------------------------------------------------
  // 2. holeEat audio convention: second arg online is victimIsSelf
  // -------------------------------------------------------------------------
  console.log('\n[2] holeEat audio convention (playerAte, victimIsSelf)');
  function newAudio() {
    const engine = new AudioEngine();
    engine.setMuted(false);
    engine.unlock();
    const ctx = FakeAudioContext.last;
    const reset = (time) => {
      ctx.currentTime = time;
      ctx.tones.length = 0;
      ctx.noises.length = 0;
    };
    const tones = () => ctx.tones.slice();
    const hasType = (type, freq, eps = 1) => ctx.tones.some((tone) => tone.type === type && Math.abs(tone.freq - freq) <= eps);
    return { engine, ctx, reset, tones, hasType };
  }
  const midi = (n) => 440 * Math.pow(2, (n - 69) / 12);

  {
    const a = newAudio();
    a.reset(1);
    a.engine.holeEat(true, false); // I eat another human: online main passes victimIsSelf=false
    ok(a.tones().length >= 6, 'I eat a human: local holeEat fanfare plays', a.tones());
    ok(a.hasType('sawtooth', 160), 'I eat a human: local eat tone is present');
    ok(!a.hasType('triangle', midi(64), 0.5), 'I eat a human: death descending motif is NOT played');
  }
  {
    const a = newAudio();
    a.reset(1);
    a.engine.holeEat(false, true); // I am eaten: victimIsSelf=true
    ok(a.tones().length > 0, 'I am eaten: death audio plays');
    ok(a.hasType('triangle', midi(64), 0.5), 'I am eaten: death descending motif starts at midi 64');
    ok(!a.hasType('sawtooth', 160), 'I am eaten: local eater fanfare is NOT played');
  }
  {
    const a = newAudio();
    a.reset(1);
    a.engine.holeEat(true, false); // I eat AI: victimIsSelf=false
    ok(a.hasType('sawtooth', 160), 'I eat AI: local holeEat fanfare plays');
    ok(!a.hasType('triangle', midi(64), 0.5), 'I eat AI: no death motif');
  }
  {
    const a = newAudio();
    a.reset(1);
    a.engine.holeEat(false, false); // remote ordinary holeEat
    eq(a.tones().length, 1, 'unrelated holeEat: only one quiet remote tone');
    ok(a.hasType('sine', 180), 'unrelated holeEat: quiet remote 180Hz tone');
    ok(!a.hasType('sawtooth', 160) && !a.hasType('triangle', midi(64), 0.5), 'unrelated holeEat: neither local fanfare nor death audio');
  }

  // -------------------------------------------------------------------------
  // 3. eat(): local and remote ordinary eat sounds have independent cooldowns
  // -------------------------------------------------------------------------
  console.log('\n[3] eat() independent local/remote cooldowns');
  {
    const a = newAudio();
    a.reset(1.0);
    a.engine.eat(1.2, 'house', false); // remote first in the same frame
    const afterRemote = a.tones().length;
    eq(afterRemote, 1, 'same frame: remote ordinary eat plays its quiet tone');

    a.engine.eat(1.2, 'house', true); // local second at the SAME timestamp must not be swallowed
    ok(a.tones().length > afterRemote + 2, 'same frame: local ordinary eat still plays after remote eat (not suppressed by shared cooldown)', a.tones());

    const afterBoth = a.tones().length;
    a.ctx.currentTime = 1.01;
    a.engine.eat(1.2, 'house', true);
    eq(a.tones().length, afterBoth, 'local eat is still rate-limited within 28ms');
    a.engine.eat(1.2, 'house', false);
    eq(a.tones().length, afterBoth, 'remote eat is still rate-limited within 110ms');

    a.ctx.currentTime = 1.12;
    const beforeNext = a.tones().length;
    a.engine.eat(1.2, 'house', false);
    eq(a.tones().length, beforeNext + 1, 'remote eat plays again after 110ms');
    a.engine.eat(1.2, 'house', true);
    ok(a.tones().length > beforeNext + 1 + 2, 'local eat also plays after 28ms even when remote played first in that frame');

    const afterFrame = a.tones().length;
    a.ctx.currentTime = 1.15;
    a.engine.eat(1.2, 'house', false);
    eq(a.tones().length, afterFrame, 'remote cooldown does not affect local: remote 30ms after previous remote is suppressed');
    a.engine.eat(1.2, 'house', true);
    ok(a.tones().length > afterFrame + 2, 'local still plays at 1.15 while remote is within its 110ms cooldown');
  }
  {
    const a = newAudio();
    a.reset(2.0);
    a.engine.eat(0.5, 'prop', false); // remote tiny eat consumes remote limiter but emits nothing
    eq(a.tones().length, 0, 'remote tiny eat emits no tone');
    a.ctx.currentTime = 2.05;
    a.engine.eat(1.2, 'house', false);
    eq(a.tones().length, 0, 'remote tiny eat still advances remote throttle');
    a.engine.eat(1.2, 'house', true);
    ok(a.tones().length > 2, 'local eat unaffected by remote tiny-eat throttle');
  }

  console.log(`\nONLINE FEEDBACK PASS — ${passed} checks`);
} finally {
  await vite.close();
}
