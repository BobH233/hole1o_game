import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { PartyState } from '../../../shared/party';
import { surfaceY } from '../sim/layout';
import { GeoBag } from './geom';

/**
 * World-space visuals for friend-room party feature markers and P09 candies.
 *
 * Everything is pooled per kind and animated solely from the 20 Hz match tick, so
 * a paused match (same tick) holds exactly the same pose. Ground pads stay compact
 * (below the minimum hole radius + 0.3 trigger distance) while the bright floating
 * models keep the markers readable from across the city.
 */

type PartyKind = 'game' | 'penalty' | 'candy';

interface KindStyle {
  ringColor: string;
  ringOpacity: number;
  ringRadius: number;
  glowColor: string;
  glowOpacity: number;
  glowRadius: number;
  shadowRadius: number;
  modelY: number;
  bobAmp: number;
  bobSpeed: number;
  beamColor?: string;
  beamOpacity?: number;
  beamHeight?: number;
  beamRadius?: number;
}

const KIND_STYLE: Record<PartyKind, KindStyle> = {
  game: {
    ringColor: '#ffd447',
    ringOpacity: 0.95,
    ringRadius: 0.95,
    glowColor: '#ffb52e',
    glowOpacity: 0.25,
    glowRadius: 0.92,
    shadowRadius: 0.62,
    modelY: 1.42,
    bobAmp: 0.14,
    bobSpeed: 3.2,
    beamColor: '#ffe27a',
    beamOpacity: 0.16,
    beamHeight: 4.4,
    beamRadius: 0.62,
  },
  penalty: {
    ringColor: '#c77dff',
    ringOpacity: 0.95,
    ringRadius: 0.9,
    glowColor: '#9b4dff',
    glowOpacity: 0.26,
    glowRadius: 0.88,
    shadowRadius: 0.62,
    modelY: 1.05,
    bobAmp: 0.1,
    bobSpeed: 2.7,
    beamColor: '#b56cff',
    beamOpacity: 0.19,
    beamHeight: 3.9,
    beamRadius: 0.66,
  },
  candy: {
    ringColor: '#ff7eb9',
    ringOpacity: 0.92,
    ringRadius: 0.56,
    glowColor: '#ff5fa2',
    glowOpacity: 0.22,
    glowRadius: 0.56,
    shadowRadius: 0.4,
    modelY: 0.61,
    bobAmp: 0.085,
    bobSpeed: 4.4,
  },
};

const GAME_SALT = 0.7;
const PENALTY_SALT = 2.1;
const CANDY_SALT = 4.3;
const FADE_TICKS = 8;

interface PoolItem {
  kind: PartyKind;
  key: string;
  id: string;
  group: THREE.Group;
  model: THREE.Group;
  lid?: THREE.Mesh;
  ring: THREE.Mesh;
  glow: THREE.Mesh;
  shadow: THREE.Mesh;
  beam?: THREE.Mesh;
  phase: number;
  expiresTick: number;
  x: number;
  z: number;
}

interface DesiredItem {
  kind: PartyKind;
  id: string;
  x: number;
  z: number;
  expiresTick: number;
}

const STYLE_MATERIAL_KEYS = ['ring', 'glow', 'beam'] as const;
type StyleMaterialKey = typeof STYLE_MATERIAL_KEYS[number];

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function phaseFor(id: string, salt: number): number {
  return ((hashId(id) % 4096) / 4096) * Math.PI * 2 + salt;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function createShadowTexture(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / size - 0.5;
      const dy = (y + 0.5) / size - 0.5;
      const d = Math.min(1, Math.hypot(dx, dy) * 2);
      const alpha = Math.pow(1 - d, 1.75);
      const i = (y * size + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(alpha * 255);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.name = 'party-shadow-texture';
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Flat dashed ring used as a rotating ground beacon (outer radius 1, XY plane). */
function createDashedRingGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const dashes = 10;
  for (let i = 0; i < dashes; i++) {
    const start = (i / dashes) * Math.PI * 2;
    parts.push(new THREE.RingGeometry(0.76, 1, 5, 1, start, (Math.PI * 2 / dashes) * 0.62));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) throw new Error('party ring merge failed');
  merged.computeBoundingSphere();
  return merged;
}

const GAME_FACES: Array<{
  axis: 'x' | 'y' | 'z';
  sign: 1 | -1;
  color: string;
  pips: number;
  pipColor: string;
}> = [
  { axis: 'x', sign: 1, color: '#ff4d6d', pips: 1, pipColor: '#fffdf2' },
  { axis: 'x', sign: -1, color: '#2fb8f0', pips: 6, pipColor: '#fffdf2' },
  { axis: 'y', sign: 1, color: '#ffc93a', pips: 2, pipColor: '#5a3110' },
  { axis: 'y', sign: -1, color: '#2ecc8f', pips: 5, pipColor: '#fffdf2' },
  { axis: 'z', sign: 1, color: '#9b7bff', pips: 3, pipColor: '#fffdf2' },
  { axis: 'z', sign: -1, color: '#ff8c42', pips: 4, pipColor: '#fffdf2' },
];

function pipLayout(count: number): Array<[number, number]> {
  const c = 0.21;
  switch (count) {
    case 1:
      return [[0, 0]];
    case 2:
      return [[-c, -c], [c, c]];
    case 3:
      return [[-c, -c], [0, 0], [c, c]];
    case 4:
      return [[-c, -c], [-c, c], [c, -c], [c, c]];
    case 5:
      return [[-c, -c], [-c, c], [0, 0], [c, -c], [c, c]];
    case 6:
      return [[-c, -c], [-c, 0], [-c, c], [c, -c], [c, 0], [c, c]];
    default:
      return [[0, 0]];
  }
}

function buildGameDieGeometry(material: THREE.Material): THREE.BufferGeometry {
  const bag = new GeoBag();
  const half = 0.47;
  // Cream rounded body peeks around the six coloured face plates as a glossy bevel.
  bag.rbox(0.94, 0.94, 0.94, 0.15, '#fff3d8', 0, 0, 0, {}, 3);
  for (const face of GAME_FACES) {
    const plate = 0.74;
    const plateCenter = half - 0.005;
    if (face.axis === 'x') {
      bag.rbox(0.08, plate, plate, 0.045, face.color, face.sign * plateCenter, 0, 0, {}, 2);
    } else if (face.axis === 'y') {
      bag.rbox(plate, 0.08, plate, 0.045, face.color, 0, face.sign * plateCenter, 0, {}, 2);
    } else {
      bag.rbox(plate, plate, 0.08, 0.045, face.color, 0, 0, face.sign * plateCenter, {}, 2);
    }
    const pipPos = face.sign * (plateCenter + 0.036);
    for (const [u, v] of pipLayout(face.pips)) {
      if (face.axis === 'x') {
        bag.cyl(0.066, 0.066, 0.04, face.pipColor, pipPos, v, u, { rz: Math.PI / 2, seg: 12 });
      } else if (face.axis === 'y') {
        bag.cyl(0.066, 0.066, 0.04, face.pipColor, u, pipPos, v, { seg: 12 });
      } else {
        bag.cyl(0.066, 0.066, 0.04, face.pipColor, u, v, pipPos, { rx: Math.PI / 2, seg: 12 });
      }
    }
  }
  return bag.build(material).geometry;
}

function buildPenaltyGeometry(material: THREE.Material): {
  box: THREE.BufferGeometry;
  lid: THREE.BufferGeometry;
} {
  // Box body: deep violet with a hot-pink ribbon wrap and darker base trim.
  const body = new GeoBag();
  body.rbox(0.84, 0.62, 0.84, 0.085, '#7b3ff2', 0, -0.08, 0, {}, 3);
  body.rbox(0.22, 0.64, 0.88, 0.035, '#ff5fa2', 0, -0.08, 0, {}, 2);
  body.rbox(0.88, 0.64, 0.22, 0.035, '#ff5fa2', 0, -0.08, 0, {}, 2);
  body.rbox(0.9, 0.09, 0.9, 0.04, '#5b27cc', 0, -0.42, 0, {}, 2);

  // Lid geometry is centred on its own hinge so the prank lid can bounce locally.
  const lid = new GeoBag();
  lid.rbox(0.93, 0.17, 0.93, 0.06, '#a970ff', 0, 0, 0, {}, 3);
  lid.rbox(0.22, 0.19, 0.98, 0.04, '#ff6cb4', 0, 0, 0, {}, 2);
  lid.rbox(0.98, 0.19, 0.22, 0.04, '#ff6cb4', 0, 0, 0, {}, 2);
  lid.torus(0.16, 0.055, '#ffd447', -0.18, 0.23, 0, { sx: 1.15, sy: 0.8, rz: 0.22, radial: 8, tubular: 20 });
  lid.torus(0.16, 0.055, '#ffd447', 0.18, 0.23, 0, { sx: 1.15, sy: 0.8, rz: -0.22, radial: 8, tubular: 20 });
  lid.sphere(0.105, '#ffdf5e', 0, 0.18, 0.02, { detail: 1 });

  return { box: body.build(material).geometry, lid: lid.build(material).geometry };
}

function buildCandyGeometry(material: THREE.Material): THREE.BufferGeometry {
  const bag = new GeoBag();
  // Bright wrapped sweet: pink core, cream swirl bands, sunny twisted wrappers.
  bag.sphere(0.25, '#ff5fa8', 0, 0, 0, { ws: 18, hs: 12, sx: 1.1, sy: 0.94, sz: 0.94 });
  bag.torus(0.225, 0.032, '#fff4fb', -0.105, 0, 0, { ry: Math.PI / 2, radial: 6, tubular: 18 });
  bag.torus(0.225, 0.032, '#fff4fb', 0.105, 0, 0, { ry: Math.PI / 2, radial: 6, tubular: 18 });
  bag.cone(0.215, 0.34, '#ffe066', 0.46, 0, 0, { rz: Math.PI / 2, seg: 14 });
  bag.cone(0.215, 0.34, '#ffe066', -0.46, 0, 0, { rz: -Math.PI / 2, seg: 14 });
  bag.torus(0.18, 0.045, '#fff0a8', 0.61, 0, 0, { ry: Math.PI / 2, radial: 6, tubular: 18 });
  bag.torus(0.18, 0.045, '#fff0a8', -0.61, 0, 0, { ry: Math.PI / 2, radial: 6, tubular: 18 });
  bag.add(new THREE.OctahedronGeometry(0.065, 0), '#fff6b0', 0.1, 0.35, 0.16);
  bag.add(new THREE.OctahedronGeometry(0.05, 0), '#8cf5ff', -0.2, -0.3, 0.12);
  bag.add(new THREE.OctahedronGeometry(0.045, 0), '#ffffff', 0.43, -0.27, -0.05);
  return bag.build(material).geometry;
}

export class PartyMarkers {
  readonly root = new THREE.Group();

  private readonly scene: THREE.Scene;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly textures: THREE.Texture[] = [];
  private readonly styleMaterials: Record<PartyKind, Partial<Record<StyleMaterialKey, THREE.Material>>> = {
    game: {},
    penalty: {},
    candy: {},
  };

  private readonly markerMaterial: THREE.MeshStandardMaterial;
  private readonly shadowMaterial: THREE.MeshBasicMaterial;
  private readonly shadowGeometry: THREE.BufferGeometry;
  private readonly glowGeometry: THREE.BufferGeometry;
  private readonly ringGeometry: THREE.BufferGeometry;
  private readonly beamGeometry: THREE.BufferGeometry;
  private readonly gameGeometry: THREE.BufferGeometry;
  private readonly penaltyBodyGeometry: THREE.BufferGeometry;
  private readonly penaltyLidGeometry: THREE.BufferGeometry;
  private readonly candyGeometry: THREE.BufferGeometry;

  private readonly pools: Record<PartyKind, PoolItem[]> = { game: [], penalty: [], candy: [] };
  private readonly free: Record<PartyKind, PoolItem[]> = { game: [], penalty: [], candy: [] };
  private readonly active = new Map<string, PoolItem>();
  private disposed = false;

  constructor(scene: THREE.Scene) {
    this.scene = scene;

    this.markerMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.3,
      metalness: 0.1,
    });
    this.markerMaterial.name = 'party-marker-material';
    this.materials.push(this.markerMaterial);

    for (const kind of ['game', 'penalty', 'candy'] as const) {
      const style = KIND_STYLE[kind];
      const ring = new THREE.MeshBasicMaterial({
        color: new THREE.Color(style.ringColor),
        transparent: true,
        opacity: style.ringOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      ring.name = `party-${kind}-ring-material`;
      const glow = new THREE.MeshBasicMaterial({
        color: new THREE.Color(style.glowColor),
        transparent: true,
        opacity: style.glowOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      });
      glow.name = `party-${kind}-glow-material`;
      this.styleMaterials[kind].ring = ring;
      this.styleMaterials[kind].glow = glow;
      this.materials.push(ring, glow);
      if (style.beamColor !== undefined) {
        const beam = new THREE.MeshBasicMaterial({
          color: new THREE.Color(style.beamColor),
          transparent: true,
          opacity: style.beamOpacity ?? 0.16,
          depthWrite: false,
          side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending,
          toneMapped: false,
        });
        beam.name = `party-${kind}-beam-material`;
        this.styleMaterials[kind].beam = beam;
        this.materials.push(beam);
      }
    }

    const shadowTex = createShadowTexture();
    this.textures.push(shadowTex);
    this.shadowMaterial = new THREE.MeshBasicMaterial({
      map: shadowTex,
      color: new THREE.Color('#17112e'),
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      toneMapped: false,
    });
    this.shadowMaterial.name = 'party-shadow-material';
    this.materials.push(this.shadowMaterial);

    this.shadowGeometry = new THREE.CircleGeometry(1, 24);
    this.glowGeometry = new THREE.CircleGeometry(1, 32);
    this.ringGeometry = createDashedRingGeometry();
    this.beamGeometry = new THREE.CylinderGeometry(0.38, 1, 1, 16, 1, true);
    this.gameGeometry = buildGameDieGeometry(this.markerMaterial);
    const penalty = buildPenaltyGeometry(this.markerMaterial);
    this.penaltyBodyGeometry = penalty.box;
    this.penaltyLidGeometry = penalty.lid;
    this.candyGeometry = buildCandyGeometry(this.markerMaterial);
    this.geometries.push(
      this.shadowGeometry,
      this.glowGeometry,
      this.ringGeometry,
      this.beamGeometry,
      this.gameGeometry,
      this.penaltyBodyGeometry,
      this.penaltyLidGeometry,
      this.candyGeometry,
    );

    this.root.name = 'party-markers';
    this.root.visible = false;
    scene.add(this.root);
  }

  sync(state: PartyState | undefined, tick: number): void {
    if (this.disposed) return;
    const safeTick = Number.isFinite(tick) ? tick : 0;

    if (!state) {
      for (const [key, item] of this.active) this.release(key, item);
      this.root.visible = false;
      return;
    }

    const desired = new Map<string, DesiredItem>();
    if (Array.isArray(state.markers)) {
      for (const marker of state.markers) {
        if (!marker || (marker.kind !== 'game' && marker.kind !== 'penalty')) continue;
        if (!Number.isFinite(marker.x) || !Number.isFinite(marker.z)) continue;
        const expiresTick = Number.isFinite(marker.expiresTick) ? marker.expiresTick : Infinity;
        if (safeTick >= expiresTick) continue;
        desired.set(`marker:${marker.kind}:${marker.id}`, {
          kind: marker.kind,
          id: String(marker.id),
          x: marker.x,
          z: marker.z,
          expiresTick,
        });
      }
    }
    if (Array.isArray(state.candies)) {
      for (const candy of state.candies) {
        if (!candy) continue;
        if (!Number.isFinite(candy.x) || !Number.isFinite(candy.z)) continue;
        const expiresTick = Number.isFinite(candy.untilTick) ? candy.untilTick : Infinity;
        if (safeTick >= expiresTick) continue;
        desired.set(`candy:${candy.id}`, {
          kind: 'candy',
          id: String(candy.id),
          x: candy.x,
          z: candy.z,
          expiresTick,
        });
      }
    }

    for (const [key, item] of this.active) {
      if (desired.has(key)) continue;
      this.release(key, item);
    }

    const time = safeTick / 20;
    for (const [key, d] of desired) {
      let item = this.active.get(key);
      if (!item) item = this.acquire(key, d);
      item.expiresTick = d.expiresTick;
      if (item.x !== d.x || item.z !== d.z) {
        const y = surfaceY(d.x, d.z);
        item.group.position.set(d.x, y, d.z);
        item.x = d.x;
        item.z = d.z;
      }
      this.animate(item, safeTick, time);
    }

    this.root.visible = this.active.size > 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active.clear();
    this.free.game.length = 0;
    this.free.penalty.length = 0;
    this.free.candy.length = 0;
    this.pools.game.length = 0;
    this.pools.penalty.length = 0;
    this.pools.candy.length = 0;
    this.root.visible = false;
    this.root.removeFromParent();
    this.root.clear();
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries.length = 0;
    for (const material of this.materials) material.dispose();
    this.materials.length = 0;
    for (const texture of this.textures) texture.dispose();
    this.textures.length = 0;
  }

  private acquire(key: string, d: DesiredItem): PoolItem {
    let item = this.free[d.kind].pop();
    if (!item) item = this.createItem(d.kind);
    item.key = key;
    item.id = d.id;
    item.phase = phaseFor(`${d.kind}:${d.id}`, d.kind === 'game' ? GAME_SALT : d.kind === 'penalty' ? PENALTY_SALT : CANDY_SALT);
    item.x = Number.NaN;
    item.z = Number.NaN;
    item.expiresTick = d.expiresTick;
    item.group.name = d.kind === 'candy' ? `party-candy:${d.id}` : `party-marker:${d.kind}:${d.id}`;
    item.group.userData.partyKind = d.kind;
    item.group.userData.partyId = d.id;
    item.group.visible = true;
    item.group.scale.setScalar(1);
    this.active.set(key, item);
    return item;
  }

  private release(key: string, item: PoolItem): void {
    this.active.delete(key);
    item.key = '';
    item.group.visible = false;
    item.group.scale.setScalar(1);
    item.x = Number.NaN;
    item.z = Number.NaN;
    if (this.free[item.kind].indexOf(item) < 0) this.free[item.kind].push(item);
  }

  private createItem(kind: PartyKind): PoolItem {
    const style = KIND_STYLE[kind];
    const group = new THREE.Group();
    group.visible = false;

    const shadow = new THREE.Mesh(this.shadowGeometry, this.shadowMaterial);
    shadow.name = `party-${kind}-shadow`;
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.032;
    shadow.scale.setScalar(style.shadowRadius);
    shadow.renderOrder = 1;

    const glowMat = this.styleMaterials[kind].glow!;
    const glow = new THREE.Mesh(this.glowGeometry, glowMat);
    glow.name = `party-${kind}-glow`;
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = 0.045;
    glow.scale.setScalar(style.glowRadius);
    glow.renderOrder = 2;

    const ringMat = this.styleMaterials[kind].ring!;
    const ring = new THREE.Mesh(this.ringGeometry, ringMat);
    ring.name = `party-${kind}-ring`;
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.056;
    ring.scale.setScalar(style.ringRadius);
    ring.renderOrder = 3;

    group.add(shadow, glow, ring);

    let beam: THREE.Mesh | undefined;
    const beamMat = this.styleMaterials[kind].beam;
    if (beamMat && style.beamHeight !== undefined) {
      beam = new THREE.Mesh(this.beamGeometry, beamMat);
      beam.name = `party-${kind}-beam`;
      beam.position.y = 0.06 + style.beamHeight / 2;
      beam.scale.set(style.beamRadius ?? 0.6, style.beamHeight, style.beamRadius ?? 0.6);
      beam.renderOrder = 4;
      group.add(beam);
    }

    const model = new THREE.Group();
    model.name = `party-${kind}-model`;
    if (kind === 'game') {
      const die = new THREE.Mesh(this.gameGeometry, this.markerMaterial);
      die.name = 'party-game-die';
      die.castShadow = true;
      model.add(die);
    } else if (kind === 'penalty') {
      const box = new THREE.Mesh(this.penaltyBodyGeometry, this.markerMaterial);
      box.name = 'party-penalty-box';
      box.castShadow = true;
      model.add(box);
      const lid = new THREE.Mesh(this.penaltyLidGeometry, this.markerMaterial);
      lid.name = 'party-penalty-lid';
      lid.position.y = 0.27;
      lid.castShadow = true;
      model.add(lid);
      model.userData.lid = lid;
    } else {
      const candy = new THREE.Mesh(this.candyGeometry, this.markerMaterial);
      candy.name = 'party-candy-sweet';
      candy.castShadow = true;
      model.add(candy);
      model.scale.setScalar(0.92);
    }
    model.position.y = style.modelY;
    group.add(model);

    let lid: THREE.Mesh | undefined;
    if (kind === 'penalty') {
      const candidate = model.children.find((c) => c.name === 'party-penalty-lid');
      if (candidate instanceof THREE.Mesh) lid = candidate;
    }

    this.root.add(group);
    const item: PoolItem = {
      kind,
      key: '',
      id: '',
      group,
      model,
      lid,
      ring,
      glow,
      shadow,
      beam,
      phase: 0,
      expiresTick: Infinity,
      x: Number.NaN,
      z: Number.NaN,
    };
    this.pools[kind].push(item);
    return item;
  }

  private animate(item: PoolItem, tick: number, time: number): void {
    const kind = item.kind;
    const style = KIND_STYLE[kind];
    const phase = item.phase;

    const remaining = Number.isFinite(item.expiresTick) ? item.expiresTick - tick : Infinity;
    let fade = 1;
    if (remaining < FADE_TICKS) {
      const u = clamp01(remaining / FADE_TICKS);
      fade = u * u * (3 - 2 * u);
    }
    item.group.scale.setScalar(fade);

    const bob = Math.sin(time * style.bobSpeed + phase);

    const ringPulse = 1 + 0.07 * Math.sin(time * 4.2 + phase);
    item.ring.rotation.z = time * (kind === 'candy' ? 1.55 : 0.75) + phase;
    item.ring.scale.setScalar(style.ringRadius * ringPulse);
    item.glow.scale.setScalar(style.glowRadius * (1 + 0.1 * Math.sin(time * 3.6 + phase + 0.8)));
    item.shadow.scale.setScalar(style.shadowRadius * (1 - 0.06 * bob));

    if (kind === 'game') {
      item.model.position.y = style.modelY + bob * style.bobAmp;
      item.model.rotation.y = time * 1.55 + phase;
      item.model.rotation.x = Math.sin(time * 1.6 + phase) * 0.13;
      item.model.rotation.z = Math.cos(time * 1.25 + phase) * 0.1;
    } else if (kind === 'penalty') {
      item.model.position.y = style.modelY + bob * style.bobAmp;
      item.model.rotation.y = Math.sin(time * 1.05 + phase) * 0.42;
      item.model.rotation.z = Math.sin(time * 2.2 + phase + 0.4) * 0.13;
      item.model.rotation.x = Math.cos(time * 1.75 + phase) * 0.08;
      if (item.lid) {
        const jiggle = Math.max(0, Math.sin(time * 4.6 + phase));
        const pop = jiggle * jiggle;
        item.lid.position.y = 0.27 + pop * 0.09;
        item.lid.rotation.z = Math.sin(time * 5.3 + phase) * 0.05 * (0.35 + pop);
        item.lid.rotation.x = Math.cos(time * 4.1 + phase) * 0.04 * (0.35 + pop);
      }
    } else {
      item.model.position.y = style.modelY + bob * style.bobAmp;
      item.model.rotation.y = time * 2.2 + phase;
      item.model.rotation.z = Math.sin(time * 3.4 + phase) * 0.15;
      item.model.rotation.x = Math.cos(time * 2.7 + phase) * 0.08;
    }

    if (item.beam && style.beamHeight !== undefined) {
      const radiusPulse = 1 + 0.06 * Math.sin(time * 2.4 + phase);
      const heightPulse = 0.96 + 0.04 * Math.sin(time * 2.0 + phase);
      const radius = (style.beamRadius ?? 0.6) * radiusPulse;
      const height = style.beamHeight * heightPulse;
      item.beam.scale.set(radius, height, radius);
      item.beam.position.y = 0.06 + height / 2;
    }
  }
}
