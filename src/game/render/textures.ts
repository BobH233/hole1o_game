import * as THREE from 'three';
import type { PickupType } from '../sim/types';

const textureCache = new Map<string, THREE.CanvasTexture>();

const ZH_FONT = '"ZCOOL KuaiLe", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const NUM_FONT = '"Fredoka", "ZCOOL KuaiLe", "PingFang SC", sans-serif';

export const CANVAS_FONT_SAMPLE =
  '黑洞大冒险玩具店冰淇淋糖果屋咖啡面包房披萨书店花店礼品果汁小吃烘焙海鲜热狗爆米花甜甜圈椰子冰摩天轮蛋糕钟楼风车灯塔你桃桃薄荷葡萄磁力冲刺双倍金礼盒地标吞噬冠军分秒×0123456789';

/** Call after webfonts are loaded so canvas labels use the bundled display faces. */
export async function preloadCanvasFonts(): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return;
  try {
    await Promise.all([
      document.fonts.load('400 64px "ZCOOL KuaiLe"', CANVAS_FONT_SAMPLE),
      document.fonts.load('600 64px "Fredoka"', '0123456789×x2'),
      document.fonts.load('700 64px "Fredoka"', '0123456789×x2'),
    ]);
  } catch {
    // Fallback fonts still render everything.
  }
}

function canvasTexture(key: string, w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const existing = textureCache.get(key);
  if (existing) return existing;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is not available');
  draw(ctx);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  textureCache.set(key, tex);
  return tex;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function signTexture(text: string, bg: string, fg: string, border = '#fff6e0'): THREE.CanvasTexture {
  const key = `sign:${text}:${bg}:${fg}:${border}`;
  return canvasTexture(key, 512, 192, (ctx) => {
    ctx.clearRect(0, 0, 512, 192);
    ctx.save();
    // soft drop shadow plate
    ctx.fillStyle = 'rgba(20, 24, 52, 0.22)';
    roundRect(ctx, 24, 30, 464, 144, 44);
    ctx.fill();
    ctx.fillStyle = border;
    roundRect(ctx, 16, 16, 480, 148, 46);
    ctx.fill();
    ctx.fillStyle = bg;
    roundRect(ctx, 28, 28, 456, 124, 36);
    ctx.fill();
    // glossy top highlight
    const grad = ctx.createLinearGradient(0, 28, 0, 110);
    grad.addColorStop(0, 'rgba(255,255,255,0.28)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    roundRect(ctx, 36, 34, 440, 74, 28);
    ctx.fill();
    // corner rivets
    ctx.fillStyle = border;
    for (const x of [52, 460]) {
      ctx.beginPath();
      ctx.arc(x, 150, 6, 0, Math.PI * 2);
      ctx.fill();
    }
    // text
    ctx.font = `400 92px ${ZH_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(20, 24, 52, 0.28)';
    ctx.fillText(text, 258, 97);
    ctx.fillStyle = fg;
    ctx.fillText(text, 256, 92);
    ctx.restore();
  });
}

export interface LabelStyle {
  bg: string;
  fg: string;
  border: string;
  glow?: string;
}

export function holeLabelTexture(text: string, style: LabelStyle, wide = false): THREE.CanvasTexture {
  const splitGraphemes = (value: string): string[] => {
    const Segmenter = (Intl as unknown as {
      Segmenter?: new (locales?: string | string[], options?: { granularity: 'grapheme' }) => {
        segment(input: string): Iterable<{ segment: string }>;
      };
    }).Segmenter;
    if (typeof Segmenter === 'function') {
      return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(value), (part) => part.segment);
    }
    return Array.from(value);
  };
  const fitLabelText = (
    ctx: CanvasRenderingContext2D,
    value: string,
    baseFont: number,
    minFont: number,
    maxWidth: number,
  ): { text: string; fontSize: number } => {
    ctx.font = `400 ${baseFont}px ${ZH_FONT}`;
    const fullWidth = ctx.measureText(value).width;
    if (fullWidth <= maxWidth + 0.01) return { text: value, fontSize: baseFont };
    // Shrink according to the measured glyph width first, never below the readable floor.
    let size = Math.max(minFont, Math.min(baseFont, (baseFont * maxWidth) / fullWidth));
    ctx.font = `400 ${size}px ${ZH_FONT}`;
    while (size > minFont && ctx.measureText(value).width > maxWidth) {
      const width = ctx.measureText(value).width;
      size = Math.max(minFont, size * Math.min(0.98, maxWidth / width));
      ctx.font = `400 ${size}px ${ZH_FONT}`;
    }
    if (ctx.measureText(value).width <= maxWidth) return { text: value, fontSize: size };
    // Still too wide at the readable floor: keep that size and truncate on grapheme boundaries.
    ctx.font = `400 ${minFont}px ${ZH_FONT}`;
    const ellipsis = '…';
    if (ctx.measureText(ellipsis).width > maxWidth) return { text: ellipsis, fontSize: minFont };
    const graphemes = splitGraphemes(value);
    let lo = 0;
    let hi = graphemes.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = graphemes.slice(0, mid).join('') + ellipsis;
      if (ctx.measureText(candidate).width <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    const prefix = graphemes.slice(0, lo).join('').trimEnd();
    return { text: prefix ? prefix + ellipsis : ellipsis, fontSize: minFont };
  };

  const key = `hole-label:${text}:${style.bg}:${style.fg}:${style.border}:${wide}`;
  const canvasWidth = wide ? 384 : 320;
  const canvasHeight = 160;
  return canvasTexture(key, canvasWidth, canvasHeight, (ctx) => {
    ctx.clearRect(0, 0, canvasWidth, canvasHeight);
    ctx.save();
    const cx = canvasWidth / 2;
    const w = wide ? 320 : 248;
    const x = cx - w / 2;
    // shadow
    ctx.fillStyle = 'rgba(12, 16, 38, 0.3)';
    roundRect(ctx, x + 6, 16, w, 100, 46);
    ctx.fill();
    // border
    ctx.fillStyle = style.border;
    roundRect(ctx, x, 6, w, 100, 46);
    ctx.fill();
    // inner
    ctx.fillStyle = style.bg;
    roundRect(ctx, x + 10, 16, w - 20, 80, 36);
    ctx.fill();
    // gloss
    const g = ctx.createLinearGradient(0, 16, 0, 70);
    g.addColorStop(0, 'rgba(255,255,255,0.26)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    roundRect(ctx, x + 18, 22, w - 36, 44, 22);
    ctx.fill();
    // pointer
    ctx.beginPath();
    ctx.moveTo(cx - 28, 102);
    ctx.lineTo(cx + 28, 102);
    ctx.lineTo(cx, 138);
    ctx.closePath();
    ctx.fillStyle = style.border;
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx - 14, 102);
    ctx.lineTo(cx + 14, 102);
    ctx.lineTo(cx, 124);
    ctx.closePath();
    ctx.fillStyle = style.bg;
    ctx.fill();
    // text: centered on the canvas, fitted to the bubble's inner width and grapheme-safely truncated.
    const baseFont = wide ? 68 : 62;
    const minFont = wide ? 40 : 36;
    const maxTextWidth = w - 44;
    const label = fitLabelText(ctx, text, baseFont, minFont, maxTextWidth);
    ctx.font = `400 ${label.fontSize}px ${ZH_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(8, 12, 30, 0.32)';
    ctx.fillText(label.text, cx + 2, 62);
    ctx.fillStyle = style.fg;
    ctx.fillText(label.text, cx, 58);
    ctx.restore();
  });
}

export function landmarkLabelTexture(text: string): THREE.CanvasTexture {
  const key = `landmark-label:${text}`;
  return canvasTexture(key, 640, 176, (ctx) => {
    ctx.clearRect(0, 0, 640, 176);
    ctx.save();
    // ribbon body
    ctx.fillStyle = 'rgba(24, 20, 48, 0.3)';
    roundRect(ctx, 20, 26, 600, 112, 56);
    ctx.fill();
    ctx.fillStyle = '#fff7dc';
    roundRect(ctx, 12, 14, 600, 112, 56);
    ctx.fill();
    const g = ctx.createLinearGradient(0, 14, 0, 126);
    g.addColorStop(0, '#ffe679');
    g.addColorStop(0.55, '#ffc83d');
    g.addColorStop(1, '#ff9f2e');
    ctx.fillStyle = g;
    roundRect(ctx, 24, 26, 576, 88, 44);
    ctx.fill();
    // stars
    ctx.fillStyle = '#7a3d00';
    star(ctx, 74, 70, 22, 10);
    star(ctx, 550, 70, 22, 10);
    ctx.font = `400 60px ${ZH_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(105, 48, 0, 0.32)';
    ctx.fillText(text, 322, 74);
    ctx.fillStyle = '#3c2350';
    ctx.fillText(text, 320, 69);
    ctx.restore();
  });
}

function star(ctx: CanvasRenderingContext2D, cx: number, cy: number, outer: number, inner: number): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const px = cx + Math.cos(a) * r;
    const py = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

export function numberBadgeTexture(n: string): THREE.CanvasTexture {
  const key = `badge:${n}`;
  return canvasTexture(key, 256, 256, (ctx) => {
    ctx.clearRect(0, 0, 256, 256);
    // outer glow diamond
    ctx.save();
    ctx.translate(128, 128);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = 'rgba(255, 224, 90, 0.32)';
    roundRect(ctx, -100, -100, 200, 200, 36);
    ctx.fill();
    ctx.fillStyle = '#fff7dc';
    roundRect(ctx, -82, -82, 164, 164, 30);
    ctx.fill();
    const g = ctx.createLinearGradient(-82, -82, 82, 82);
    g.addColorStop(0, '#ffe76e');
    g.addColorStop(1, '#ff9d2e');
    ctx.fillStyle = g;
    roundRect(ctx, -70, -70, 140, 140, 24);
    ctx.fill();
    ctx.restore();
    ctx.font = `700 124px ${NUM_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(100, 45, 0, 0.3)';
    ctx.fillText(n, 132, 138);
    ctx.fillStyle = '#3b2350';
    ctx.fillText(n, 128, 132);
  });
}

export function pickupTexture(type: PickupType): THREE.CanvasTexture {
  const key = `pickup:${type}`;
  return canvasTexture(key, 256, 256, (ctx) => {
    ctx.clearRect(0, 0, 256, 256);
    // face circle
    ctx.save();
    ctx.beginPath();
    ctx.arc(128, 128, 122, 0, Math.PI * 2);
    ctx.clip();
    const grad = ctx.createLinearGradient(0, 10, 0, 246);
    if (type === 'magnet') {
      grad.addColorStop(0, '#ff86b6');
      grad.addColorStop(1, '#e62470');
    } else if (type === 'boost') {
      grad.addColorStop(0, '#ffe066');
      grad.addColorStop(1, '#ff9c1a');
    } else {
      grad.addColorStop(0, '#7ee9ff');
      grad.addColorStop(1, '#168fd8');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 256);
    // gloss arc
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(128, 128, 98, Math.PI * 1.08, Math.PI * 1.52);
    ctx.stroke();
    if (type === 'magnet') {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 32;
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.arc(128, 122, 48, Math.PI, 0, false);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      roundRect(ctx, 62, 122, 34, 52, 10);
      ctx.fill();
      roundRect(ctx, 160, 122, 34, 52, 10);
      ctx.fill();
      // colored tips
      ctx.fillStyle = '#ffe066';
      roundRect(ctx, 62, 142, 34, 32, 8);
      ctx.fill();
      roundRect(ctx, 160, 142, 34, 32, 8);
      ctx.fill();
    } else if (type === 'boost') {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(146, 34);
      ctx.lineTo(78, 134);
      ctx.lineTo(122, 134);
      ctx.lineTo(102, 218);
      ctx.lineTo(186, 106);
      ctx.lineTo(140, 106);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.font = `700 124px ${NUM_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(8, 46, 88, 0.24)';
      ctx.fillText('×2', 132, 138);
      ctx.fillStyle = '#ffffff';
      ctx.fillText('×2', 128, 132);
    }
    ctx.restore();
  });
}

export function clockTexture(): THREE.CanvasTexture {
  return canvasTexture('clock-face', 256, 256, (ctx) => {
    ctx.clearRect(0, 0, 256, 256);
    ctx.fillStyle = '#fff8e8';
    ctx.beginPath();
    ctx.arc(128, 128, 116, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ff7a9c';
    ctx.lineWidth = 16;
    ctx.stroke();
    ctx.strokeStyle = '#3b355f';
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6;
      const r1 = i % 3 === 0 ? 84 : 94;
      ctx.lineWidth = i % 3 === 0 ? 10 : 6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(128 + Math.cos(a) * r1, 128 + Math.sin(a) * r1);
      ctx.lineTo(128 + Math.cos(a) * 104, 128 + Math.sin(a) * 104);
      ctx.stroke();
    }
    // hands (10:10-ish)
    ctx.strokeStyle = '#3b355f';
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(128, 128);
    ctx.lineTo(128 + Math.cos(-Math.PI * 0.86) * 54, 128 + Math.sin(-Math.PI * 0.86) * 54);
    ctx.stroke();
    ctx.strokeStyle = '#ff6b6b';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(128, 128);
    ctx.lineTo(128 + Math.cos(-Math.PI * 0.2) * 78, 128 + Math.sin(-Math.PI * 0.2) * 78);
    ctx.stroke();
    ctx.fillStyle = '#ffd166';
    ctx.beginPath();
    ctx.arc(128, 128, 15, 0, Math.PI * 2);
    ctx.fill();
  });
}

export function tileTexture(kind: 'plaza' | 'sweet' | 'boardwalk'): THREE.CanvasTexture {
  const key = `tile:${kind}`;
  const tex = canvasTexture(key, 256, 256, (ctx) => {
    if (kind === 'boardwalk') {
      ctx.fillStyle = '#e7a35b';
      ctx.fillRect(0, 0, 256, 256);
      const cols = 4;
      const w = 256 / cols;
      for (let i = 0; i < cols; i++) {
        ctx.fillStyle = i % 2 === 0 ? '#f1b56c' : '#eaa65e';
        ctx.fillRect(i * w + 2, 0, w - 4, 256);
        // wood grain
        ctx.strokeStyle = 'rgba(150, 84, 30, 0.16)';
        ctx.lineWidth = 2;
        for (let k = 0; k < 3; k++) {
          ctx.beginPath();
          const gx = i * w + 14 + k * 18;
          ctx.moveTo(gx, 14 + (i * 31 + k * 59) % 60);
          ctx.bezierCurveTo(gx + 5, 90, gx - 4, 150, gx + 2, 236);
          ctx.stroke();
        }
      }
      ctx.fillStyle = 'rgba(120, 68, 28, 0.5)';
      for (let i = 0; i <= cols; i++) ctx.fillRect(i * w - 2, 0, 4, 256);
      // horizontal board joints, staggered
      for (let i = 0; i < cols; i++) {
        const off = i * 37 % 128;
        for (let y = off; y < 256; y += 128) {
          ctx.fillStyle = 'rgba(120, 68, 28, 0.45)';
          ctx.fillRect(i * w + 2, y, w - 4, 4);
          ctx.fillStyle = 'rgba(255, 230, 180, 0.35)';
          ctx.fillRect(i * w + 2, y + 4, w - 4, 2);
        }
      }
    } else {
      const a = kind === 'sweet' ? '#ffe3dd' : '#fff0d8';
      const b = kind === 'sweet' ? '#ffc9c9' : '#ffd9b5';
      const n = 4;
      const s = 256 / n;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          ctx.fillStyle = (x + y) % 2 === 0 ? a : b;
          ctx.fillRect(x * s, y * s, s, s);
        }
      }
      ctx.strokeStyle = kind === 'sweet' ? 'rgba(255, 150, 160, 0.35)' : 'rgba(230, 170, 120, 0.35)';
      ctx.lineWidth = 2;
      for (let i = 0; i <= n; i++) {
        ctx.beginPath();
        ctx.moveTo(i * s, 0);
        ctx.lineTo(i * s, 256);
        ctx.moveTo(0, i * s);
        ctx.lineTo(256, i * s);
        ctx.stroke();
      }
      if (kind === 'sweet') {
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            if ((x + y) % 2 === 0) {
              ctx.beginPath();
              ctx.arc(x * s + s / 2, y * s + s / 2, 5, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
      }
    }
  });
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function waterFoamTexture(): THREE.CanvasTexture {
  return canvasTexture('water-foam', 256, 64, (ctx) => {
    ctx.clearRect(0, 0, 256, 64);
    const grad = ctx.createLinearGradient(0, 0, 256, 0);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.25, 'rgba(255,255,255,0.85)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.8, 'rgba(255,255,255,0.6)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      for (let x = 0; x <= 256; x += 8) {
        const y = 14 + i * 16 + Math.sin((x / 256) * Math.PI * 6 + i * 1.7) * 5;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineTo(256, 64);
      ctx.lineTo(0, 64);
      ctx.closePath();
      ctx.fill();
    }
  });
}

export function softCircleTexture(): THREE.CanvasTexture {
  return canvasTexture('soft-circle', 64, 64, (ctx) => {
    ctx.clearRect(0, 0, 64, 64);
    const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.4, 'rgba(255,255,255,0.9)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
  });
}
