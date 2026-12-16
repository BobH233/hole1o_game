import * as THREE from 'three';
import type { EntityDef, EntityState, SimState } from '../sim/types';
import { makeSprite } from './geom';
import { landmarkLabelTexture, numberBadgeTexture } from './textures';

export interface EntityView {
  def: EntityDef;
  group: THREE.Group;
  /** Solid meshes hidden while the object is faded for camera visibility. */
  occluder: boolean;
  occluded: boolean;
  setOccluded(v: boolean): void;
  /** Reset transient visual animation when a view is (re)activated or spawned. */
  resetVisual?: () => void;
  /** Optional per-frame animation (ferris wheel, landmark markers, gold crates, pedestrians…). */
  update?: (ambientTime: number, dt: number, state?: EntityState, simState?: SimState) => void;
  /** Read-only rig values for deterministic animation tests. */
  pedDebug?: () => {
    mode: string;
    phase: number;
    speed: number;
    legL: number;
    legR: number;
    armL: number;
    armR: number;
    headYaw: number;
    rigY: number;
    upperLean: number;
    runBlend: number;
    reactBlend: number;
    grabBlend: number;
  };
  /** Landmark target overlay. */
  target?: THREE.Group;
  targetBadge?: THREE.Sprite;
  targetRings?: THREE.Mesh[];
  setTargetVisible?: (v: boolean) => void;
}

export function lighten(hex: string, amount: number): string {
  const c = new THREE.Color(hex);
  c.lerp(new THREE.Color('#ffffff'), Math.min(1, Math.max(0, amount)));
  return `#${c.getHexString()}`;
}

export function darken(hex: string, amount: number): string {
  const c = new THREE.Color(hex);
  c.lerp(new THREE.Color('#11152c'), Math.min(1, Math.max(0, amount)));
  return `#${c.getHexString()}`;
}

export function indexOfId(id: string): number {
  const m = /(\d+)$/.exec(id);
  return m ? parseInt(m[1], 10) : 0;
}

export function signPlane(text: string, bg: string, fg: string, border: string, width: number, tex: THREE.Texture): THREE.Mesh {
  const height = width / 2.667;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, toneMapped: false, side: THREE.FrontSide }),
  );
  mesh.renderOrder = 3;
  void text;
  void bg;
  void fg;
  void border;
  return mesh;
}

export const SIGN_BG = '#27335f';
export const SIGN_FG = '#ffe37a';
export const SIGN_BORDER = '#fff3d4';

export interface LandmarkOverlay {
  target: THREE.Group;
  badge: THREE.Sprite;
  rings: THREE.Mesh[];
}

/** Adds a numbered roll-call beacon used in landmark mode. */
export function addLandmarkOverlay(view: EntityView, def: EntityDef, topY: number, targetY: number): LandmarkOverlay {
  const label = makeSprite(landmarkLabelTexture(def.label ?? ''), 4.7, 1.29, false);
  label.position.set(0, topY + 1.55, 0);
  view.group.add(label);

  const target = new THREE.Group();
  target.position.set(0, 0, 0);
  target.visible = false;

  const beamMat = new THREE.MeshBasicMaterial({
    color: 0xffdf66,
    transparent: true,
    opacity: 0.2,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 1.55, targetY, 20, 1, true), beamMat);
  beam.position.y = targetY / 2;
  beam.renderOrder = 5;
  target.add(beam);

  const innerMat = new THREE.MeshBasicMaterial({
    color: 0xfff3b0,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const inner = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.55, targetY, 14, 1, true), innerMat);
  inner.position.y = targetY / 2;
  inner.renderOrder = 6;
  target.add(inner);

  const badge = makeSprite(numberBadgeTexture(String((def.landmarkIndex ?? 0) + 1)), 2.5, 2.5, false);
  badge.position.y = targetY + 0.25;
  target.add(badge);

  const rings: THREE.Mesh[] = [];
  for (let i = 0; i < 2; i++) {
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(2.5 + i * 0.55, 0.085, 8, 56),
      new THREE.MeshBasicMaterial({
        color: i === 0 ? 0xffdf5a : 0xfff4c2,
        transparent: true,
        opacity: i === 0 ? 0.9 : 0.6,
        toneMapped: false,
      }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.34 + i * 0.04;
    target.add(ring);
    rings.push(ring);
  }

  view.group.add(target);
  view.target = target;
  view.targetBadge = badge;
  view.targetRings = rings;
  view.setTargetVisible = (v: boolean) => {
    target.visible = v;
  };
  return { target, badge, rings };
}

/** Animated landmark marker: pulsing rings + bobbing number badge. */
export function updateLandmarkOverlay(overlay: LandmarkOverlay, active: boolean, t: number): void {
  if (!active) return;
  overlay.badge.position.y = overlay.target.children[0].position.y * 2 + 0.35 + Math.sin(t * 2.6) * 0.22;
  const p1 = 1 + 0.08 * Math.sin(t * 3.4);
  overlay.rings[0].scale.setScalar(p1);
  overlay.rings[0].rotation.z = t * 0.5;
  const p2 = 1 + 0.12 * Math.sin(t * 3.0 + 1.2);
  overlay.rings[1].scale.setScalar(p2);
}
