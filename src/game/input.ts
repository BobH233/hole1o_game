import { CAMERA_AZIMUTH } from './sim/constants';
import type { PlayerCommand } from './sim/types';

export interface JoystickFrame {
  active: boolean;
  pointerType: string;
  startX: number;
  startY: number;
  knobX: number;
  knobY: number;
}

const UP_X = -Math.sin(CAMERA_AZIMUTH);
const UP_Z = -Math.cos(CAMERA_AZIMUTH);
const RIGHT_X = Math.cos(CAMERA_AZIMUTH);
const RIGHT_Z = -Math.sin(CAMERA_AZIMUTH);

const KEY_UP = new Set(['KeyW', 'ArrowUp']);
const KEY_DOWN = new Set(['KeyS', 'ArrowDown']);
const KEY_LEFT = new Set(['KeyA', 'ArrowLeft']);
const KEY_RIGHT = new Set(['KeyD', 'ArrowRight']);
const CAPTURED = new Set([...KEY_UP, ...KEY_DOWN, ...KEY_LEFT, ...KEY_RIGHT]);

/**
 * Device input adapter. It converts keyboard and pointer drags into a single
 * screen-relative analogue stick and emits only plain PlayerCommand objects.
 */
export class InputController {
  private readonly keys = new Set<string>();
  private enabled = true;
  private pointerId: number | null = null;
  private pointerType = 'mouse';
  private startX = 0;
  private startY = 0;
  private curX = 0;
  private curY = 0;
  private seq = 0;
  private hasDragged = false;
  private onJoystick: ((frame: JoystickFrame) => void) | null = null;

  constructor(private readonly element: HTMLElement) {
    window.addEventListener('keydown', this.onKeyDown, { passive: false });
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibility);
    element.addEventListener('pointerdown', this.onPointerDown);
    element.addEventListener('pointermove', this.onPointerMove);
    element.addEventListener('pointerup', this.onPointerUp);
    element.addEventListener('pointercancel', this.onPointerUp);
    element.addEventListener('lostpointercapture', this.onPointerUp);
    element.addEventListener('contextmenu', this.onContextMenu);
  }

  setJoystickHandler(fn: (frame: JoystickFrame) => void): void {
    this.onJoystick = fn;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.clear();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  clear(): void {
    this.keys.clear();
    if (this.pointerId !== null) {
      try {
        this.element.releasePointerCapture(this.pointerId);
      } catch {
        // the pointer may already be released
      }
    }
    this.pointerId = null;
    this.hasDragged = false;
    this.emitJoystick(false);
  }

  resetSequence(): void {
    this.seq = 0;
  }

  /** Current screen-space stick vector: x right, y up; magnitude <= 1. */
  private screenVector(): { sx: number; sy: number } {
    let sx = 0;
    let sy = 0;
    if (!this.enabled) return { sx, sy };
    for (const k of this.keys) {
      if (KEY_RIGHT.has(k)) sx += 1;
      if (KEY_LEFT.has(k)) sx -= 1;
      if (KEY_UP.has(k)) sy += 1;
      if (KEY_DOWN.has(k)) sy -= 1;
    }
    if (this.pointerId !== null) {
      const maxRadius = this.pointerType === 'mouse' ? 56 : 52;
      const dx = this.curX - this.startX;
      const dy = this.curY - this.startY;
      const len = Math.hypot(dx, dy);
      if (len > 5) {
        const mag = Math.min(1, len / maxRadius);
        sx += (dx / len) * mag;
        sy += (-dy / len) * mag;
      }
    }
    const len = Math.hypot(sx, sy);
    if (len > 1) {
      sx /= len;
      sy /= len;
    }
    return { sx, sy };
  }

  /** Sample the next command for the simulation step. */
  sample(): PlayerCommand {
    const { sx, sy } = this.screenVector();
    this.seq += 1;
    // Convert screen axes (right, up) into world axes on the ground plane.
    const moveX = RIGHT_X * sx + UP_X * sy;
    const moveZ = RIGHT_Z * sx + UP_Z * sy;
    return { seq: this.seq, moveX, moveZ };
  }

  isDragging(): boolean {
    return this.pointerId !== null;
  }

  private emitJoystick(active: boolean): void {
    if (!this.onJoystick) return;
    if (!active) {
      this.onJoystick({ active: false, pointerType: this.pointerType, startX: 0, startY: 0, knobX: 0, knobY: 0 });
      return;
    }
    const maxRadius = this.pointerType === 'mouse' ? 56 : 52;
    let dx = this.curX - this.startX;
    let dy = this.curY - this.startY;
    const len = Math.hypot(dx, dy);
    if (len > maxRadius) {
      dx = (dx / len) * maxRadius;
      dy = (dy / len) * maxRadius;
    }
    this.onJoystick({
      active: true,
      pointerType: this.pointerType,
      startX: this.startX,
      startY: this.startY,
      knobX: this.startX + dx,
      knobY: this.startY + dy,
    });
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.enabled || !CAPTURED.has(e.code)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    e.preventDefault();
    this.keys.add(e.code);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private onBlur = (): void => {
    this.clear();
  };

  private onVisibility = (): void => {
    if (document.hidden) this.clear();
  };

  private onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (!this.enabled) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.pointerId !== null) return;
    // Only start an in-world drag when the press starts on the canvas itself.
    if (e.target !== this.element) return;
    this.pointerId = e.pointerId;
    this.pointerType = e.pointerType || 'mouse';
    this.startX = e.clientX;
    this.startY = e.clientY;
    this.curX = e.clientX;
    this.curY = e.clientY;
    this.hasDragged = false;
    try {
      this.element.setPointerCapture(e.pointerId);
    } catch {
      // ignore unsupported capture
    }
    e.preventDefault();
    this.emitJoystick(true);
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.pointerId !== e.pointerId) return;
    this.curX = e.clientX;
    this.curY = e.clientY;
    if (Math.hypot(this.curX - this.startX, this.curY - this.startY) > 5) this.hasDragged = true;
    if (this.pointerType !== 'mouse' || this.hasDragged) this.emitJoystick(true);
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (this.pointerId !== e.pointerId) return;
    this.pointerId = null;
    this.hasDragged = false;
    this.emitJoystick(false);
  };
}
