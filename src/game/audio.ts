type Wave = OscillatorType;

const MUTE_KEY = 'blackhole_muted_v1';

function readMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

function saveMuted(muted: boolean): void {
  try {
    localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function midi(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

/**
 * Tiny synthesised soundscape (no external audio assets).
 * BGM is a soft marimba/shaker groove; all effects are short envelopes.
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = readMuted();
  private paused = false;
  private bgmStep = 0;
  private nextBgmTime = 0;
  private lastLocalEatAt = 0;
  private lastRemoteEatAt = 0;
  private bgmGain = 0;
  private bgmRunning = false;

  isMuted(): boolean {
    return this.muted;
  }

  /** Call from a user gesture. Safe to call repeatedly. */
  unlock(): void {
    if (!this.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      try {
        this.ctx = new Ctor();
      } catch {
        return;
      }
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.9;
      this.master.connect(this.ctx.destination);
      this.sfxBus = this.ctx.createGain();
      this.sfxBus.gain.value = 0.72;
      this.sfxBus.connect(this.master);
      this.musicBus = this.ctx.createGain();
      this.musicBus.gain.value = 0;
      this.musicBus.connect(this.master);
      // reusable noise buffer
      const len = Math.floor(this.ctx.sampleRate * 0.45);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      this.noiseBuffer = buf;
      this.nextBgmTime = this.ctx.currentTime + 0.1;
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    saveMuted(muted);
    if (this.ctx && this.master) {
      const now = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setTargetAtTime(muted ? 0 : 0.9, now, 0.025);
    }
  }

  toggleMuted(): boolean {
    this.unlock();
    this.setMuted(!this.muted);
    return this.muted;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) this.bgmRunning = false;
  }

  setBgmRunning(running: boolean): void {
    if (this.bgmRunning === running) return;
    this.bgmRunning = running;
    if (running && this.ctx) this.nextBgmTime = this.ctx.currentTime + 0.08;
  }

  /** Called every animation frame; schedules a few notes ahead. */
  tick(): void {
    const ctx = this.ctx;
    if (!ctx || !this.musicBus) return;
    if (!this.bgmRunning || this.paused || this.muted) {
      this.bgmGain += (0 - this.bgmGain) * 0.05;
      this.musicBus.gain.setTargetAtTime(this.bgmGain, ctx.currentTime, 0.06);
      if (this.bgmRunning && this.nextBgmTime < ctx.currentTime) this.nextBgmTime = ctx.currentTime + 0.05;
      return;
    }
    this.bgmGain += (0.115 - this.bgmGain) * 0.05;
    this.musicBus.gain.setTargetAtTime(this.bgmGain, ctx.currentTime, 0.08);
    const stepDur = 60 / 106 / 2; // eighth notes at 106 bpm
    if (this.nextBgmTime < ctx.currentTime) this.nextBgmTime = ctx.currentTime + 0.04;
    let guard = 0;
    while (this.nextBgmTime < ctx.currentTime + 0.16 && guard < 6) {
      this.scheduleBgmStep(this.bgmStep, this.nextBgmTime);
      this.bgmStep += 1;
      this.nextBgmTime += stepDur;
      guard += 1;
    }
  }

  private scheduleBgmStep(step: number, when: number): void {
    const ctx = this.ctx;
    const bus = this.musicBus;
    if (!ctx || !bus) return;
    // Four-bar progression: Cmaj7 | Am7 | Fmaj7 | G6, each bar 8 eighth-notes.
    const bar = Math.floor(step / 8) % 4;
    const pos = step % 8;
    const chords = [
      [60, 64, 67, 71],
      [57, 60, 64, 67],
      [53, 57, 60, 64],
      [55, 59, 62, 64],
    ];
    const roots = [48, 45, 41, 43];
    const chord = chords[bar];
    // marimba-like pluck pattern
    const melodyIdx = [0, 1, 2, 3, 2, 1, 2, 3][pos];
    const pentaLift = [0, 7, 4, 9, 7, 4, 12, 7];
    const note = chord[melodyIdx] + (pos % 2 === 1 ? pentaLift[(pos + bar) % 8] - 4 : 0) + 12;
    this.musicTone(midi(note), when, 0.34, 0.085, 'sine', 0.008, 0.6);
    let pan = ((step * 5) % 7) / 7 - 0.4;
    void pan;
    // second soft voice on off-beats
    if (pos % 2 === 0) {
      this.musicTone(midi(chord[(pos / 2 + bar) % 4] + 12), when + 0.015, 0.42, 0.042, 'triangle', 0.01, -0.35);
    }
    // bass
    if (pos === 0 || pos === 3 || pos === 6) {
      this.musicTone(midi(roots[bar] - (pos === 6 ? 0 : 0)), when, 0.5, 0.12, 'sine', 0.012, 0.05, 0.42);
    }
    // shaker / hat pattern
    if (pos % 2 === 1 || pos === 4) {
      this.musicNoise(when, 0.055, 0.035, 5200, 0.35, pos === 4 ? 0.055 : 0.025);
    }
    if (pos === 0) this.musicNoise(when, 0.1, 0.04, 900, 0.3, 0.026);
  }

  private musicTone(freq: number, when: number, dur: number, peak: number, type: Wave, attack: number, pan = 0, slideDown = 0): void {
    const ctx = this.ctx;
    const bus = this.musicBus;
    if (!ctx || !bus) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, when);
    if (slideDown > 0) osc.frequency.exponentialRampToValueAtTime(Math.max(30, freq * (1 - slideDown)), when + dur * 0.8);
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(peak, when + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    let dest: AudioNode = g;
    if (ctx.createStereoPanner) {
      const p = ctx.createStereoPanner();
      p.pan.value = pan;
      g.connect(p);
      dest = p;
    }
    osc.connect(g);
    dest.connect(bus);
    osc.start(when);
    osc.stop(when + dur + 0.04);
  }

  private musicNoise(when: number, dur: number, attack: number, freq: number, q: number, peak: number): void {
    const ctx = this.ctx;
    const bus = this.musicBus;
    if (!ctx || !bus || !this.noiseBuffer) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = freq;
    filter.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(peak, when + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    src.connect(filter);
    filter.connect(g);
    g.connect(bus);
    src.start(when);
    src.stop(when + dur + 0.02);
  }

  // -------------------------------------------------------------------------
  // SFX primitives
  // -------------------------------------------------------------------------

  private sfxTone(
    freq: number,
    when: number,
    dur: number,
    peak: number,
    type: Wave = 'sine',
    slideTo?: number,
    pan = 0,
    attack = 0.006,
  ): void {
    const ctx = this.ctx;
    const bus = this.sfxBus;
    if (!ctx || !bus) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, freq), when);
    if (slideTo !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), when + dur * 0.92);
    }
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(peak, when + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    let dest: AudioNode = g;
    if (ctx.createStereoPanner && pan !== 0) {
      const p = ctx.createStereoPanner();
      p.pan.value = pan;
      g.connect(p);
      dest = p;
    }
    osc.connect(g);
    dest.connect(bus);
    osc.start(when);
    osc.stop(when + dur + 0.04);
  }

  private sfxNoise(when: number, dur: number, peak: number, freq: number, type: BiquadFilterType = 'bandpass', slideTo?: number): void {
    const ctx = this.ctx;
    const bus = this.sfxBus;
    if (!ctx || !bus || !this.noiseBuffer) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.setValueAtTime(freq, when);
    if (slideTo !== undefined) filter.frequency.exponentialRampToValueAtTime(slideTo, when + dur);
    filter.Q.value = 0.9;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(peak, when + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    src.connect(filter);
    filter.connect(g);
    g.connect(bus);
    src.start(when);
    src.stop(when + dur + 0.03);
  }

  private now(): number {
    return this.ctx ? this.ctx.currentTime : 0;
  }

  // -------------------------------------------------------------------------
  // Game sounds
  // -------------------------------------------------------------------------

  uiClick(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    this.sfxTone(720, t, 0.055, 0.08, 'triangle', 520);
    this.sfxNoise(t, 0.025, 0.025, 1800, 'highpass');
  }

  uiSelect(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    this.sfxTone(520, t, 0.06, 0.06, 'sine', 660);
  }

  start(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    this.sfxNoise(t, 0.38, 0.09, 500, 'bandpass', 2800);
    [60, 64, 67, 72].forEach((n, i) => {
      this.sfxTone(midi(n + 12), t + i * 0.075, 0.28, 0.11, 'triangle', undefined, (i - 1.5) * 0.25);
    });
  }

  eat(size: number, kind: string, isPlayer: boolean, combo = 1): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    if (!isPlayer) {
      if (t - this.lastRemoteEatAt < 0.11) return;
      this.lastRemoteEatAt = t;
      if (size < 0.8) return;
      this.sfxTone(Math.max(70, 190 - size * 18), t, 0.14, 0.028, 'sine', 60);
      return;
    }
    if (t - this.lastLocalEatAt < 0.028) return;
    this.lastLocalEatAt = t;
    const pitchUp = 1 + Math.min(0.35, (combo - 1) * 0.035);
    const base = (360 - Math.min(230, size * 62)) * pitchUp;
    // bubble "bloop"
    this.sfxTone(Math.max(140, base), t, 0.13 + Math.min(0.1, size * 0.025), 0.14, 'sine', Math.max(70, base * 0.48), -0.08);
    this.sfxTone(Math.max(180, base * 1.5), t + 0.012, 0.075, 0.055, 'triangle', base * 0.9, 0.12);
    if (size >= 1.15) {
      // soft thump for vehicles / bigger meals
      this.sfxNoise(t, 0.12, 0.06, 240, 'lowpass', 90);
    }
    if (kind === 'gold') {
      [84, 88, 91, 96].forEach((n, i) => this.sfxTone(midi(n), t + 0.04 + i * 0.045, 0.3, 0.07, 'triangle', undefined, i % 2 ? 0.2 : -0.2));
    } else if (kind === 'landmark') {
      this.sfxTone(74, t, 0.8, 0.22, 'sine', 44);
      this.sfxNoise(t, 0.55, 0.13, 160, 'lowpass', 65);
      [72, 76, 79, 84, 88, 91].forEach((n, i) => {
        this.sfxTone(midi(n), t + 0.1 + i * 0.07, 0.42, 0.085, 'triangle', undefined, (i % 3 - 1) * 0.3);
      });
    } else if (kind === 'tall' || kind === 'building') {
      this.sfxTone(92, t, 0.28, 0.16, 'sine', 48);
      this.sfxNoise(t, 0.22, 0.09, 220, 'lowpass', 80);
      this.sfxTone(midi(76), t + 0.07, 0.22, 0.06, 'triangle');
      this.sfxTone(midi(79), t + 0.12, 0.24, 0.055, 'triangle');
    } else if (kind === 'house') {
      this.sfxTone(110, t, 0.2, 0.11, 'sine', 58);
      this.sfxTone(midi(74), t + 0.06, 0.2, 0.05, 'triangle');
    } else if (size >= 0.8) {
      this.sfxTone(midi(79), t + 0.05, 0.16, 0.045, 'sine');
    }
  }

  combo(mult: number): void {
    if (!this.ctx || this.muted || mult < 2) return;
    const t = this.now();
    this.sfxTone(midi(72 + mult * 2), t, 0.09, 0.045, 'sine', midi(76 + mult * 2));
  }

  bump(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    this.sfxTone(118, t, 0.12, 0.095, 'sine', 64);
    this.sfxNoise(t, 0.06, 0.035, 420, 'lowpass');
  }

  pickup(type: 'magnet' | 'boost' | 'double'): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    const notes =
      type === 'magnet' ? [67, 72, 76, 79] : type === 'boost' ? [67, 74, 79, 86] : [72, 76, 81, 84];
    notes.forEach((n, i) => {
      this.sfxTone(midi(n), t + i * 0.055, 0.24, 0.11, type === 'boost' ? 'square' : 'triangle', undefined, (i - 1.5) * 0.22, 0.004);
    });
    if (type === 'boost') this.sfxNoise(t, 0.3, 0.08, 700, 'bandpass', 3400);
    if (type === 'magnet') this.sfxTone(180, t, 0.35, 0.07, 'sine', 420);
    if (type === 'double') {
      this.sfxTone(midi(96), t + 0.24, 0.3, 0.09, 'sine');
      this.sfxTone(midi(100), t + 0.29, 0.32, 0.07, 'triangle');
    }
  }

  levelUp(level: number): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    const base = 64 + level * 2;
    this.sfxNoise(t, 0.45, 0.08, 600, 'bandpass', 3600);
    [0, 4, 7, 12, 16, 19].forEach((st, i) => {
      this.sfxTone(midi(base + st), t + 0.05 + i * 0.065, 0.4, 0.11, 'triangle', undefined, (i % 2 ? 1 : -1) * 0.25, 0.005);
    });
    this.sfxTone(70, t, 0.38, 0.14, 'sine', 42);
  }

  holeEat(playerAte: boolean, victimWasHuman: boolean): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    if (victimWasHuman) {
      this.death();
      return;
    }
    if (playerAte) {
      this.sfxTone(160, t, 0.28, 0.2, 'sawtooth', 60, 0, 0.01);
      this.sfxTone(320, t, 0.22, 0.12, 'sine', 110);
      this.sfxNoise(t, 0.35, 0.12, 400, 'bandpass', 1800);
      [72, 76, 79, 84, 88].forEach((n, i) => this.sfxTone(midi(n), t + 0.08 + i * 0.055, 0.3, 0.08, 'triangle'));
    } else {
      this.sfxTone(180, t, 0.25, 0.06, 'sine', 80, 0.3);
    }
  }

  death(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    [64, 60, 56, 51].forEach((n, i) => {
      this.sfxTone(midi(n), t + i * 0.085, 0.34, 0.12, 'triangle', midi(n - 3), -0.1);
    });
    this.sfxTone(140, t, 0.45, 0.14, 'sine', 52);
    this.sfxNoise(t, 0.4, 0.06, 600, 'bandpass', 180);
  }

  respawn(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    [60, 67, 72, 76, 79].forEach((n, i) => {
      this.sfxTone(midi(n), t + i * 0.055, 0.28, 0.085, 'triangle', undefined, (i - 2) * 0.15);
    });
    this.sfxNoise(t, 0.35, 0.06, 500, 'bandpass', 3200);
  }

  goldStart(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    this.sfxTone(midi(55), t, 0.8, 0.14, 'triangle', undefined, 0, 0.02);
    this.sfxTone(midi(62), t + 0.06, 0.75, 0.11, 'triangle');
    [79, 84, 88, 91, 96, 100].forEach((n, i) => {
      this.sfxTone(midi(n), t + 0.12 + i * 0.06, 0.45, 0.085, 'triangle', undefined, i % 2 ? 0.3 : -0.3);
    });
    this.sfxNoise(t, 0.6, 0.07, 1200, 'bandpass', 5200);
  }

  goldEnd(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    this.sfxTone(midi(76), t, 0.3, 0.07, 'sine');
    this.sfxTone(midi(72), t + 0.13, 0.36, 0.065, 'sine');
  }

  tickTock(secondsLeft: number): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    const f = secondsLeft <= 3 ? 980 : 760;
    this.sfxTone(f, t, 0.07, secondsLeft <= 3 ? 0.1 : 0.075, 'triangle', f * 0.86);
    this.sfxNoise(t, 0.03, 0.02, 2400, 'highpass');
  }

  roundEnd(win: boolean, landmarkWin: boolean): void {
    if (!this.ctx || this.muted) return;
    const t = this.now();
    if (win) {
      const seq = landmarkWin
        ? [72, 76, 79, 84, 84, 88, 91, 96]
        : [72, 76, 79, 84, 88];
      seq.forEach((n, i) => {
        this.sfxTone(midi(n), t + i * 0.13, 0.55, 0.13, 'triangle', undefined, i % 2 ? 0.28 : -0.28, 0.008);
        this.sfxTone(midi(n - 12), t + i * 0.13, 0.5, 0.07, 'sine');
      });
      [48, 55, 60].forEach((n, i) => this.sfxTone(midi(n), t + i * 0.13, 0.8, 0.11, 'sine'));
      this.sfxNoise(t, 0.7, 0.065, 1400, 'bandpass', 6200);
      if (landmarkWin) {
        [91, 96, 100].forEach((n, i) => this.sfxTone(midi(n), t + 1.08 + i * 0.11, 0.7, 0.08, 'triangle'));
      }
    } else {
      [67, 64, 60, 55].forEach((n, i) => {
        this.sfxTone(midi(n), t + i * 0.15, 0.55, 0.105, 'triangle', undefined, -0.08);
      });
      this.sfxTone(midi(43), t + 0.45, 0.9, 0.1, 'sine');
    }
  }

  /** Short quiet flourish for a new personal best. */
  record(): void {
    if (!this.ctx || this.muted) return;
    const t = this.now() + 0.35;
    [84, 88, 91, 96, 100].forEach((n, i) => {
      this.sfxTone(midi(n), t + i * 0.07, 0.4, 0.075, 'triangle', undefined, i % 2 ? 0.25 : -0.25);
    });
  }
}
