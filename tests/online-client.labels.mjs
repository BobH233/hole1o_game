// Targeted tests for holeLabelTexture (src/game/render/textures.ts):
// canvas centering, measured-width font fitting, grapheme-safe ellipsis truncation,
// and unchanged art for short names / "你" / normal AI names.
// Uses a deterministic mock 2D canvas context (no browser/server/network needed).
// Usage: node tests/online-client.labels.mjs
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
function near(a, b, eps, message) {
  ok(Math.abs(a - b) <= eps, message, { a, b, eps });
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const splitGraphemes = (text) => Array.from(segmenter.segment(text), (p) => p.segment);

// Deterministic font metrics: ASCII 0.58em, CJK / ellipsis 1em, emoji clusters 1.25em.
function measureWidth(text, fontSize) {
  let em = 0;
  for (const g of splitGraphemes(text)) {
    if (g === '…') em += 1;
    else if (/^[\x00-\x7f]+$/.test(g)) em += g.length * 0.58;
    else if (/^[\u3000-\u9fff\uf900-\ufaff]+$/.test(g)) em += g.length;
    else em += 1.25;
  }
  return em * fontSize;
}

class MockCtx {
  constructor(canvas) {
    this.canvas = canvas;
    this._font = '';
    this.textAlign = 'start';
    this.textBaseline = 'alphabetic';
    this._fillStyle = '#000';
    this.path = [];
    this.shapes = [];
    this.texts = [];
    this.clears = [];
  }
  get font() { return this._font; }
  set font(v) {
    if (!/(\d+(?:\.\d+)?)px/.test(v)) throw new Error(`invalid font: ${v}`);
    this._font = v;
  }
  get fillStyle() { return this._fillStyle; }
  set fillStyle(v) { this._fillStyle = v; }
  get fontSize() {
    const m = /(\d+(?:\.\d+)?)px/.exec(this._font);
    return m ? Number(m[1]) : NaN;
  }
  save() {}
  restore() {}
  clearRect(x, y, w, h) { this.clears.push({ x, y, w, h }); }
  beginPath() { this.path = []; }
  closePath() {}
  moveTo(x, y) { this.path.push({ x, y }); }
  lineTo(x, y) { this.path.push({ x, y }); }
  arcTo(x1, y1, x2, y2) { this.path.push({ x: x1, y: y1 }, { x: x2, y: y2 }); }
  arc(x, y, r) { this.path.push({ x: x - r, y }, { x: x + r, y }, { x, y: y - r }, { x, y: y + r }); }
  createLinearGradient() {
    const grad = { kind: 'gradient', stops: [], addColorStop(t, c) { this.stops.push([t, c]); } };
    return grad;
  }
  fill() {
    const xs = this.path.map((p) => p.x);
    const ys = this.path.map((p) => p.y);
    this.shapes.push({
      fill: this._fillStyle,
      x0: Math.min(...xs), x1: Math.max(...xs),
      y0: Math.min(...ys), y1: Math.max(...ys),
      points: this.path.map((p) => ({ x: p.x, y: p.y })),
    });
  }
  measureText(text) { return { width: measureWidth(text, this.fontSize) }; }
  fillText(text, x, y) {
    this.texts.push({
      text, x, y,
      font: this._font,
      fontSize: this.fontSize,
      textAlign: this.textAlign,
      textBaseline: this.textBaseline,
      fill: this._fillStyle,
    });
  }
}

globalThis.document = {
  createElement(tag) {
    if (tag !== 'canvas') throw new Error(`unexpected element: ${tag}`);
    const canvas = { width: 0, height: 0, __ctx: null };
    canvas.getContext = (type) => {
      if (type !== '2d') return null;
      if (!canvas.__ctx) canvas.__ctx = new MockCtx(canvas);
      return canvas.__ctx;
    };
    return canvas;
  },
};

const vite = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'silent',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
});

try {
  const { holeLabelTexture } = await vite.ssrLoadModule('/src/game/render/textures.ts');
  const STYLE_HUMAN = { bg: '#20264c', fg: '#fff5cf', border: '#ffe04a' };
  const STYLE_AI = { bg: '#2fe0b0', fg: '#18203f', border: '#ffffff' };

  function render(text, style, wide) {
    const tex = holeLabelTexture(text, style, wide);
    const canvas = tex.image;
    const ctx = canvas.__ctx;
    const fills = ctx.texts.filter((t) => t.fill === style.fg);
    const shadows = ctx.texts.filter((t) => t.fill === 'rgba(8, 12, 30, 0.32)');
    ok(ctx.texts.length === 2 && fills.length === 1 && shadows.length === 1, `precondition: one fill + one shadow text drawn for ${JSON.stringify(text)}`, ctx.texts);
    return { canvas, ctx, fill: fills[0], shadow: shadows[0] };
  }

  function assertCentered(r, wide, label) {
    const W = wide ? 384 : 320;
    const cx = W / 2;
    const bubbleW = wide ? 320 : 248;
    const { ctx, canvas } = r;
    ok(canvas.width === W && canvas.height === 160, `${label}: canvas ${W}x160`, { w: canvas.width, h: canvas.height });
    ok(ctx.clears.length === 1 && ctx.clears[0].w === W && ctx.clears[0].h === 160, `${label}: clearRect covers the whole canvas`);
    ok(ctx.shapes.length === 6, `${label}: shadow + border + inner + gloss + outer pointer + inner pointer`, ctx.shapes.length);
    const [shadow, border, inner, gloss, pointerOuter, pointerInner] = ctx.shapes;
    const bubbleX0 = cx - bubbleW / 2;
    near(shadow.x0, bubbleX0 + 6, 0.01, `${label}: shadow keeps its +6 x offset and is centered on the bubble`);
    near(shadow.x1, bubbleX0 + 6 + bubbleW, 0.01, `${label}: shadow right edge`);
    for (const [shape, name] of [[border, 'border'], [inner, 'inner'], [gloss, 'gloss']]) {
      near((shape.x0 + shape.x1) / 2, cx, 0.01, `${label}: ${name} horizontally centered on canvas (${(shape.x0 + shape.x1) / 2} vs ${cx})`);
    }
    near(border.x1 - border.x0, bubbleW, 0.01, `${label}: bubble width unchanged (${bubbleW})`);
    near(border.x0, bubbleX0, 0.01, `${label}: bubble left edge`);
    // Pointer triangles: base symmetric around cx, apex on cx.
    const [oA, oB, oApex] = pointerOuter.points;
    const [iA, iB, iApex] = pointerInner.points;
    near((oA.x + oB.x) / 2, cx, 0.01, `${label}: outer pointer base centered`);
    near(oApex.x, cx, 0.01, `${label}: outer pointer apex centered`);
    near(oApex.y, 138, 0.01, `${label}: outer pointer apex height unchanged`);
    near((iA.x + iB.x) / 2, cx, 0.01, `${label}: inner pointer base centered`);
    near(iApex.x, cx, 0.01, `${label}: inner pointer apex centered`);
    near(iApex.y, 124, 0.01, `${label}: inner pointer apex height unchanged`);
    near(oB.x - oA.x, 56, 0.01, `${label}: outer pointer base width unchanged`);
    near(iB.x - iA.x, 28, 0.01, `${label}: inner pointer base width unchanged`);
    // Text: textAlign center, centered at canvas center with the unchanged +2/+4 shadow offset.
    ok(r.fill.textAlign === 'center' && r.fill.textBaseline === 'middle', `${label}: text alignment unchanged`, { align: r.fill.textAlign, baseline: r.fill.textBaseline });
    near(r.fill.x, cx, 0.01, `${label}: fill text centered on canvas (${r.fill.x} vs ${cx})`);
    near(r.shadow.x, cx + 2, 0.01, `${label}: shadow text keeps +2 x offset`);
    near(r.fill.y, 58, 0.01, `${label}: fill text y unchanged`);
    near(r.shadow.y, 62, 0.01, `${label}: shadow text y unchanged`);
    const textWidth = measureWidth(r.fill.text, r.fill.fontSize);
    ok(textWidth <= bubbleW - 44 + 0.01, `${label}: label "${r.fill.text}" (${textWidth.toFixed(1)}px) fits inside the bubble inner width (${bubbleW - 44}px)`, { textWidth, font: r.fill.fontSize });
  }

  console.log('\n[1] short names / "你" / normal AI names keep the existing art and font sizes');
  {
    const you = render('你', STYLE_HUMAN, true);
    assertCentered(you, true, 'local "你" (wide)');
    ok(you.fill.text === '你' && you.fill.fontSize === 68 && you.fill.font === '400 68px "ZCOOL KuaiLe", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif', 'wide "你" keeps 68px font, full text, and original font stack', you.fill);
    const shapes = you.ctx.shapes;
    ok(shapes[0].x0 === 38 && shapes[1].x0 === 32 && shapes[2].x0 === 42 && shapes[3].x0 === 50, 'wide short label keeps the exact original bubble/shadow/inner/gloss geometry (x=32, shadow x=38, inner x=42, gloss x=50)', shapes.map((s) => s.x0));
    ok(shapes[4].points[0].x === 164 && shapes[4].points[1].x === 220 && shapes[4].points[2].x === 192 && shapes[4].points[2].y === 138, 'wide short label keeps the exact original outer pointer geometry');
    ok(shapes[5].points[0].x === 178 && shapes[5].points[1].x === 206 && shapes[5].points[2].x === 192 && shapes[5].points[2].y === 124, 'wide short label keeps the exact original inner pointer geometry');
    ok(you.fill.x === 192 && you.fill.y === 58 && you.shadow.x === 194 && you.shadow.y === 62, 'wide short label keeps the exact original text/shadow positions');
    near(you.ctx.shapes[1].y0, 6, 0.01, 'bubble y unchanged');
    near(you.ctx.shapes[1].y1, 106, 0.01, 'bubble height unchanged');

    const human2 = render('阿澈', STYLE_HUMAN, true);
    assertCentered(human2, true, '2-char human name');
    ok(human2.fill.text === '阿澈' && human2.fill.fontSize === 68, '2-char human name keeps 68px font and is not truncated');

    // 4 CJK chars at 68px = 272px <= 276px inner budget: still full-size, not shrunk.
    const human4 = render('星河滚烫', STYLE_HUMAN, true);
    assertCentered(human4, true, '4-char human name');
    ok(human4.fill.text === '星河滚烫' && human4.fill.fontSize === 68, '4-char human name still fits at full 68px font', human4.fill);

    for (const name of ['桃桃', '薄荷', '葡萄', '布丁', '可乐', '星星']) {
      const ai = render(name, STYLE_AI, false);
      assertCentered(ai, false, `normal AI "${name}"`);
      ok(ai.fill.text === name && ai.fill.fontSize === 62 && ai.fill.font === `400 62px "ZCOOL KuaiLe", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`, `normal AI "${name}" keeps 62px font, full text and font stack`, ai.fill);
    }
    // Remote/normal canvas used to draw centered on x=192 inside a 320px canvas; now centered at 160.
    const ai = render('桃桃', STYLE_AI, false);
    ok(ai.ctx.shapes[1].x0 === 36 && ai.ctx.shapes[1].x1 === 284 && ai.fill.x === 160 && ai.fill.textAlign === 'center', 'non-wide (320px) label bubble, pointer and text are centered at x=160', { x0: ai.ctx.shapes[1].x0, x1: ai.ctx.shapes[1].x1, textX: ai.fill.x });
    const ai3 = render('薄荷汽水', STYLE_AI, false);
    assertCentered(ai3, false, '3-char AI name');
  }

  console.log('\n[2] fitting by measured glyph width (shrink before truncating)');
  {
    const mixed = render('<b>星河</b>', STYLE_HUMAN, true);
    assertCentered(mixed, true, 'mixed markup-like name "<b>星河</b>"');
    ok(mixed.fill.text === '<b>星河</b>', 'mixed name is kept intact when shrinking can fit it', mixed.fill.text);
    ok(mixed.fill.fontSize < 68 && mixed.fill.fontSize >= 40, 'mixed name shrinks below base font but stays above the readable floor', mixed.fill.fontSize);
    const mixedW = measureWidth(mixed.fill.text, mixed.fill.fontSize);
    ok(mixedW > (320 - 44) * 0.85 && mixedW <= 320 - 44, 'mixed name uses the available bubble width efficiently after shrinking', mixedW);

    const five = render('星河滚烫你', STYLE_HUMAN, true);
    assertCentered(five, true, '5-char Chinese name');
    ok(five.fill.text === '星河滚烫你' && !five.fill.text.includes('…'), '5-char Chinese name is shrunk, not truncated');
    ok(five.fill.fontSize < 68 && five.fill.fontSize > 40, '5-char Chinese name has an intermediate fitted font size', five.fill.fontSize);
    ok(measureWidth(five.fill.text, five.fill.fontSize) <= 276 && measureWidth(five.fill.text, five.fill.fontSize) > 260, '5-char fitted text fills the bubble without clipping');

    const ai4 = render('薄荷汽水', STYLE_AI, false);
    assertCentered(ai4, false, '4-char AI name on 320px canvas');
    ok(ai4.fill.text === '薄荷汽水' && !ai4.fill.text.includes('…'), '4-char AI name is shrunk rather than truncated');
    ok(ai4.fill.fontSize < 62 && ai4.fill.fontSize > 36, '4-char AI name shrinks to fit the narrower bubble', ai4.fill.fontSize);

    // Actual measured widths matter, not character count: narrow ASCII can stay larger than wide CJK.
    const asciiLong = render('ABCDEFGH', STYLE_HUMAN, true);
    assertCentered(asciiLong, true, '8-char ASCII name');
    ok(asciiLong.fill.text === 'ABCDEFGH' && asciiLong.fill.fontSize < 68 && asciiLong.fill.fontSize >= 40, 'ASCII width is measured from the font, fitting without truncation', asciiLong.fill.fontSize);
    ok(asciiLong.fill.fontSize > five.fill.fontSize, 'narrow ASCII glyphs keep a larger font than same-length wide CJK glyphs', { ascii: asciiLong.fill.fontSize, cjk: five.fill.fontSize });
  }

  console.log('\n[3] too long: readable floor + grapheme-safe truncation with ellipsis');
  {
    const longZh = '星河滚烫你是人间理想皓月清凉你是人间曙光';
    const before = longZh;
    const r = render(longZh, STYLE_HUMAN, true);
    assertCentered(r, true, 'long Chinese name (wide)');
    ok(r.fill.text.endsWith('…') && r.fill.text !== longZh, 'long Chinese name ends with an ellipsis', r.fill.text);
    ok(r.fill.fontSize === 40, 'truncated long name keeps the readable floor font (40px wide)', r.fill.fontSize);
    const prefix = r.fill.text.slice(0, -1);
    ok(longZh.startsWith(prefix) && splitGraphemes(prefix).join('') === prefix, 'ellipsis keeps a clean prefix of the original graphemes');
    ok(measureWidth(r.fill.text, 40) <= 276 && measureWidth(r.fill.text + splitGraphemes(longZh)[splitGraphemes(prefix).length], 40) > 276, 'truncation keeps the maximum prefix that fits with the ellipsis');
    ok(longZh === before, 'original nickname string is not mutated');

    const longAi = render('薄荷汽水桃桃葡萄布丁可乐星星', STYLE_AI, false);
    assertCentered(longAi, false, 'long Chinese AI name (320px)');
    ok(longAi.fill.text.endsWith('…') && longAi.fill.fontSize === 36, 'long name on the 320px canvas keeps the 36px readable floor and truncates', longAi.fill);
    ok(measureWidth(longAi.fill.text, 36) <= 204, 'truncated 320px text fits the bubble inner width');

    const longMixed = render('Player<tag>星河🎮滚烫你是人间理想曙光', STYLE_HUMAN, true);
    assertCentered(longMixed, true, 'long mixed ASCII/CJK/emoji name');
    ok(longMixed.fill.text.endsWith('…') && longMixed.fill.fontSize === 40, 'long mixed name truncates at the readable floor', longMixed.fill);
    const mixedPrefix = longMixed.fill.text.slice(0, -1);
    ok(longMixed.fill.text.replace(/…$/, '') === mixedPrefix && splitGraphemes(mixedPrefix).join('') === mixedPrefix, 'mixed truncation is clean');

    const emoji = '👨‍👩‍👧‍👦✨🚀🎉🌟🔥🌈👩‍👩‍👧‍👦🎈🎈🎈🎈🎈🎈🎈🎈🎈🎈🎈🎈👨‍👩‍👧‍👦';
    const e = render(emoji, STYLE_HUMAN, true);
    assertCentered(e, true, 'long emoji name');
    ok(e.fill.text.endsWith('…') && e.fill.fontSize === 40, 'long emoji name truncates at the readable floor', e.fill);
    const ePrefix = e.fill.text.slice(0, -1);
    const origGraphemes = splitGraphemes(emoji);
    const shownGraphemes = splitGraphemes(ePrefix);
    ok(shownGraphemes.length >= 2 && shownGraphemes.length < origGraphemes.length, 'emoji truncation drops whole trailing graphemes', { shown: shownGraphemes.length, total: origGraphemes.length });
    ok(shownGraphemes.every((g, i) => g === origGraphemes[i]), 'emoji truncation keeps complete original grapheme clusters in order (no split ZWJ/surrogate pairs)');
    ok(shownGraphemes[0] === '👨‍👩‍👧‍👦', 'four-person ZWJ family emoji is kept as one grapheme unit, never split into partial people');
    ok(!/\u200d$/.test(ePrefix) && !/[\uD800-\uDBFF]$/.test(ePrefix), 'truncated emoji prefix has no dangling ZWJ or lone high surrogate');
    ok(measureWidth(e.fill.text, 40) <= 276, 'truncated emoji text fits the bubble inner width');

    // Short emoji-only nickname is not truncated, just rendered as one cluster.
    const oneEmoji = render('👨‍👩‍👧‍👦', STYLE_HUMAN, true);
    assertCentered(oneEmoji, true, 'single ZWJ emoji name');
    ok(oneEmoji.fill.text === '👨‍👩‍👧‍👦' && oneEmoji.fill.fontSize >= 40, 'short emoji name is kept intact', oneEmoji.fill);
    const shortEmojiAi = render('🎮', STYLE_AI, false);
    assertCentered(shortEmojiAi, false, 'emoji AI name');
    ok(shortEmojiAi.fill.text === '🎮' && shortEmojiAi.fill.fontSize === 62, 'short emoji AI name keeps 62px font');
  }

  console.log('\n[4] cache keys keep local/remote variants independent and reuse identical requests');
  {
    const a1 = holeLabelTexture('星河滚烫你是人间理想', STYLE_HUMAN, true);
    const a2 = holeLabelTexture('星河滚烫你是人间理想', STYLE_HUMAN, true);
    const b1 = holeLabelTexture('星河滚烫你是人间理想', STYLE_HUMAN, false);
    ok(a1 === a2, 'identical label request reuses the cached texture');
    ok(a1 !== b1 && a1.image.width === 384 && b1.image.width === 320, 'wide and non-wide labels remain separate cache entries');
  }

  console.log(`\nONLINE LABEL TEXTURE PASS — ${passed} checks`);
} finally {
  await vite.close();
}
