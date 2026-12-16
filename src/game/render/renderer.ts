import * as THREE from 'three';
import type {
  EntityDef,
  MapLayout,
  PickupType,
  SimEvent,
  SimState,
} from '../sim/types';
import { surfaceY } from '../sim/layout';
import { createBaseWorld, type BaseWorldHandle } from './baseWorld';
import { createEntityView } from './entityViews';
import { FxSystem } from './fx';
import { GHOST_MAT, VERTEX_MAT, makeSprite } from './geom';
import { landmarkLabelTexture } from './textures';
import { HoleView } from './holeView';
import { holeEatShakeAmount, isOnlineRound, localHoleIdOf } from './holeEatFeedback';
import { PICKUP_COLORS, PickupView } from './pickupView';
import type { EntityView } from './viewKit';

export type RenderQuality = 'high' | 'medium' | 'low';

interface SinkAnim {
  t: number;
  dur: number;
  fromX: number;
  fromY: number;
  fromZ: number;
  fromRotY: number;
  fromScale: number;
  toX: number;
  toZ: number;
  spinDir: number;
  spin: number;
  depth: number;
  tip: number;
  kind: string;
}

interface EntityRuntime {
  simActive: boolean;
  pop: number;
  ySmooth: number;
  sink: SinkAnim | null;
}

interface HoleAbsorb {
  t: number;
  dur: number;
  fromX: number;
  fromY: number;
  fromZ: number;
  fromR: number;
  toX: number;
  toZ: number;
  spinDir: number;
}

interface OccluderBox {
  id: string;
  view: EntityView;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

const SUN_OFFSET = new THREE.Vector3(-46, 82, -34);
const CAMERA_ELEV = 0.71;
const CAMERA_FOV = 36;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return h;
}

function rayBoxEntry(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  b: OccluderBox,
): number {
  let tmin = 0;
  let tmax = Infinity;
  const axes: Array<[number, number, number, number]> = [
    [ox, dx, b.minX, b.maxX],
    [oy, dy, b.minY, b.maxY],
    [oz, dz, b.minZ, b.maxZ],
  ];
  for (const [o, d, mn, mx] of axes) {
    if (Math.abs(d) < 1e-7) {
      if (o < mn || o > mx) return Infinity;
    } else {
      let t1 = (mn - o) / d;
      let t2 = (mx - o) / d;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return Infinity;
    }
  }
  return tmin;
}

export class GameRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;

  private readonly baseWorld: BaseWorldHandle;
  private layout: MapLayout | null = null;
  private lateMarkerGroup: THREE.Group | null = null;
  private readonly lateMarkerPulse: THREE.Mesh[] = [];
  private onlineGoldGroup: THREE.Group | null = null;
  private readonly onlineGoldPulse: THREE.Mesh[] = [];
  private onlineGoldKey = '';
  private readonly fx: FxSystem;
  private readonly objectsLayer = new THREE.Group();
  private readonly holesLayer = new THREE.Group();
  private readonly holeViews = new Map<string, HoleView>();
  private readonly views = new Map<string, EntityView>();
  private readonly entityRuntime = new Map<string, EntityRuntime>();
  private readonly pickupViews = new Map<string, PickupView>();
  private readonly landingMarkers: EntityView[] = [];
  private occluderBoxes: OccluderBox[] = [];
  private readonly occludedUntil = new Map<string, number>();
  private readonly holeAnims = new Map<string, HoleAbsorb>();
  private readonly sun: THREE.DirectionalLight;
  private readonly hemi: THREE.HemisphereLight;

  private ambientTime = 0;
  private worldTime = 0;
  private state: SimState | null = null;
  private loadedRound = '';
  private hasRound = false;

  private focusX = 4;
  private focusZ = 2;
  private cameraDist = 82;
  private shake = 0;
  private occlCheckAt = 0;
  private goldSparkAt = 0;
  private cameraDir = new THREE.Vector3(0.62, 0.64, 0.74);
  private quality: RenderQuality = 'high';
  private dprCap = 1.75;
  private shadowsEnabled = true;
  private viewportW = 1;
  private viewportH = 1;
  private tmpDir = new THREE.Vector3();
  private tmpRight = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#bfe9ef');

    this.camera = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 0.5, 900);
    this.camera.position.set(40, 48, 46);
    this.camera.lookAt(0, 0, 0);

    this.hemi = new THREE.HemisphereLight(0xffffff, 0xffd7af, 1.18);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff1d8, 2.35);
    this.sun.position.copy(SUN_OFFSET);
    this.sun.target.position.set(0, 0, 0);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 230;
    this.sun.shadow.camera.left = -62;
    this.sun.shadow.camera.right = 62;
    this.sun.shadow.camera.top = 62;
    this.sun.shadow.camera.bottom = -62;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.035;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    this.baseWorld = createBaseWorld();
    this.scene.add(this.baseWorld.group);

    this.objectsLayer.name = 'round-objects';
    this.scene.add(this.objectsLayer);
    this.fx = new FxSystem();
    this.scene.add(this.fx.group);
    this.holesLayer.name = 'holes';
    this.scene.add(this.holesLayer);
    // Hole views are created per round from the active SimState (single-player 4 holes,
    // online 2–8 seats with server-assigned ids, names, colors and self highlight).
  }

  setQuality(q: RenderQuality): void {
    this.quality = q;
    this.dprCap = q === 'high' ? 1.75 : q === 'medium' ? 1.25 : 1.0;
    this.shadowsEnabled = q !== 'low';
    this.renderer.shadowMap.enabled = this.shadowsEnabled;
    this.sun.castShadow = this.shadowsEnabled;
    if (this.sun.shadow.mapSize.x !== (q === 'high' ? 2048 : 1024)) {
      this.sun.shadow.mapSize.set(q === 'high' ? 2048 : 1024, q === 'high' ? 2048 : 1024);
      if (this.sun.shadow.map) {
        this.sun.shadow.map.dispose();
        this.sun.shadow.map = null;
      }
    }
    this.resize(this.viewportW, this.viewportH);
  }

  getQuality(): RenderQuality {
    return this.quality;
  }

  resize(width: number, height: number): void {
    this.viewportW = Math.max(1, width);
    this.viewportH = Math.max(1, height);
    const dpr = Math.min(window.devicePixelRatio || 1, this.dprCap);
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    const scale = (height * dpr) / (2 * Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV / 2)));
    this.fx.setPointScale(scale);
  }

  /** Bind the round's city layout (rebuilds the theme/pad layer of the base world when it changes). */
  setLayout(layout: MapLayout): void {
    if (this.layout === layout) return;
    this.layout = layout;
    this.baseWorld.applyLayout(layout);
  }

  /** Rebuilds all round-owned views from stable entity IDs of the current layout. */
  loadRound(state: SimState, layout?: MapLayout): void {
    if (layout) {
      this.layout = layout;
      this.baseWorld.applyLayout(layout);
    }
    const L = this.layout;
    if (!L) return;
    this.disposeRoundObjects();
    this.fx.clear();
    this.views.clear();
    this.entityRuntime.clear();
    this.pickupViews.clear();
    this.landmarkViews.length = 0;
    this.landingMarkers.length = 0;
    this.lateMarkerPulse.length = 0;
    this.lateMarkerGroup = null;
    this.occluderBoxes = [];
    this.occludedUntil.clear();
    this.holeAnims.clear();
    this.loadedRound = state.roundId;
    this.state = state;
    this.hasRound = true;
    this.shake = 0;
    this.occlCheckAt = 0;

    for (const def of L.entities) {
      const view = createEntityView(def);
      this.views.set(def.id, view);
      this.objectsLayer.add(view.group);
      const st = state.entities[def.id];
      const y = surfaceY(st.x, st.z);
      view.group.position.set(st.x, y, st.z);
      view.group.rotation.y = st.rotY;
      view.group.visible = st.active;
      this.entityRuntime.set(def.id, {
        simActive: st.active,
        pop: 0,
        ySmooth: y,
        sink: null,
      });
      if (view.target) view.setTargetVisible?.(false);
      if (def.kind === 'landmark') this.landmarkViews.push(view);
      if (def.kind === 'house' || def.kind === 'building' || def.kind === 'tall') {
        const w = def.w ?? 4;
        const d = def.d ?? 4;
        const h = def.h ?? 6;
        const topExtra = def.kind === 'tall' ? 1.3 : def.kind === 'building' ? (def.variant === 'large' ? 2.3 : 1.0) : 0.35;
        this.occluderBoxes.push({
          id: def.id,
          view,
          minX: def.x - w / 2 - 0.25,
          maxX: def.x + w / 2 + 0.25,
          minY: 0.2,
          maxY: h + topExtra,
          minZ: def.z - d / 2 - 0.25,
          maxZ: def.z + d / 2 + 0.25,
        });
      }
      view.resetVisual?.();
      view.update?.(0, 0, st, state);
    }

    for (const pdef of L.pickups) {
      const pv = new PickupView(pdef);
      this.pickupViews.set(pdef.id, pv);
      this.objectsLayer.add(pv.group);
      pv.sync(state.pickups[pdef.id].active, 0);
    }

    // Telegraphed late-game drop markers (world beacons shown before landing).
    const mg = new THREE.Group();
    mg.name = 'late-drop-markers';
    mg.visible = false;
    for (const d of L.late.drops) {
      const isCargo = d.kind === 'cargo';
      const color = isCargo ? 0xffa53d : 0x4fe1ff;
      const gy = surfaceY(d.x, d.z) + 0.14;
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(isCargo ? 2.35 : 0.95, isCargo ? 0.14 : 0.085, 8, 40),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, toneMapped: false }),
      );
      ring.rotation.x = Math.PI / 2;
      ring.position.set(d.x, gy, d.z);
      ring.renderOrder = 7;
      mg.add(ring);
      this.lateMarkerPulse.push(ring);
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(isCargo ? 0.55 : 0.28, isCargo ? 1.25 : 0.55, isCargo ? 13 : 7, 14, 1, true),
        new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending, toneMapped: false,
        }),
      );
      beam.position.set(d.x, gy + (isCargo ? 6.5 : 3.5), d.z);
      beam.renderOrder = 6;
      mg.add(beam);
      if (isCargo) {
        const badge = makeSprite(landmarkLabelTexture('尾盘空投'), 4.4, 1.21, false);
        badge.position.set(d.x, gy + 12.6, d.z);
        mg.add(badge);
      }
    }
    this.lateMarkerGroup = mg;
    this.objectsLayer.add(mg);

    // Rebuild hole views for the active roster (ids / names / colors can change between rounds and rooms).
    this.disposeHoleViews();
    for (const hole of state.holes) {
      const hv = new HoleView({
        id: hole.id,
        name: hole.name,
        isHuman: hole.isHuman,
        colorA: hole.colorA,
        colorB: hole.colorB,
        colorC: hole.colorC,
        spawnX: hole.x,
        spawnZ: hole.z,
      });
      this.holeViews.set(hole.id, hv);
      this.holesLayer.add(hv.container);
      const attract = state.phase === 'ready' ? (hole.isHuman ? 2.85 : 1.35) : 1;
      hv.setAttractScale(attract);
      hv.resetForRound(hole.x, hole.z, hole.r * attract, surfaceY(hole.x, hole.z) + 0.03);
    }
    // Online / single-player gold telegraph markers never carry across rounds.
    if (this.onlineGoldGroup) this.onlineGoldGroup.visible = false;
    this.onlineGoldKey = '';
    this.snapCamera(state);
  }

  private disposeHoleViews(): void {
    for (const hv of this.holeViews.values()) {
      this.holesLayer.remove(hv.container);
      hv.container.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.MeshBasicMaterial | undefined;
        if (mat && mat !== VERTEX_MAT && mat !== GHOST_MAT) {
          const tex = (mat as THREE.MeshBasicMaterial).map;
          if (tex) tex.dispose();
          mat.dispose();
        }
      });
    }
    this.holeViews.clear();
  }

  /**
   * Telegraphed online gold-crate landing markers (3 shared crates, frames 1700–1799).
   * Separate from the single-player late-drop cargo markers. Pass null (or after goldActive) to hide.
   */
  setOnlineGoldPreview(positions: Array<{ id?: string; x: number; z: number }> | null): void {
    const list = (positions ?? []).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.z));
    if (!list.length) {
      if (this.onlineGoldGroup) this.onlineGoldGroup.visible = false;
      return;
    }
    const key = list.map((p) => `${p.x.toFixed(2)},${p.z.toFixed(2)}`).join('|');
    if (!this.onlineGoldGroup) {
      this.onlineGoldGroup = new THREE.Group();
      this.onlineGoldGroup.name = 'online-gold-preview';
      this.onlineGoldGroup.visible = false;
      this.scene.add(this.onlineGoldGroup);
    }
    if (key !== this.onlineGoldKey) {
      this.onlineGoldKey = key;
      while (this.onlineGoldGroup.children.length > 0) {
        const child = this.onlineGoldGroup.children[this.onlineGoldGroup.children.length - 1];
        child.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.geometry) mesh.geometry.dispose();
          const mat = mesh.material as THREE.Material | THREE.MeshBasicMaterial | undefined;
          if (mat && mat !== VERTEX_MAT && mat !== GHOST_MAT) {
            const tex = (mat as THREE.MeshBasicMaterial).map;
            if (tex) tex.dispose();
            mat.dispose();
          }
        });
        this.onlineGoldGroup.remove(child);
      }
      this.onlineGoldPulse.length = 0;
      for (const p of list) {
        const gy = surfaceY(p.x, p.z) + 0.13;
        const ring = new THREE.Mesh(
          new THREE.TorusGeometry(1.7, 0.11, 8, 40),
          new THREE.MeshBasicMaterial({ color: 0xffd23f, transparent: true, opacity: 0.92, toneMapped: false }),
        );
        ring.rotation.x = Math.PI / 2;
        ring.position.set(p.x, gy, p.z);
        ring.renderOrder = 7;
        this.onlineGoldGroup.add(ring);
        this.onlineGoldPulse.push(ring);
        const beam = new THREE.Mesh(
          new THREE.CylinderGeometry(0.42, 0.95, 9.5, 14, 1, true),
          new THREE.MeshBasicMaterial({
            color: 0xffc83d, transparent: true, opacity: 0.24, depthWrite: false, side: THREE.DoubleSide,
            blending: THREE.AdditiveBlending, toneMapped: false,
          }),
        );
        beam.position.set(p.x, gy + 4.75, p.z);
        beam.renderOrder = 6;
        this.onlineGoldGroup.add(beam);
        const badge = makeSprite(landmarkLabelTexture('金箱预告'), 3.4, 0.94, false);
        badge.position.set(p.x, gy + 10.0, p.z);
        this.onlineGoldGroup.add(badge);
      }
    }
    this.onlineGoldGroup.visible = true;
  }

  private readonly landmarkViews: EntityView[] = [];

  private disposeRoundObjects(): void {
    for (let i = this.objectsLayer.children.length - 1; i >= 0; i--) {
      const child = this.objectsLayer.children[i];
      child.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) {
          for (const m of mat) if (m !== VERTEX_MAT && m !== GHOST_MAT) m.dispose();
        } else if (mat && mat !== VERTEX_MAT && mat !== GHOST_MAT) {
          mat.dispose();
        }
      });
      this.objectsLayer.remove(child);
    }
  }

  private snapCamera(state: SimState): void {
    const player = state.holes.find((h) => h.isHuman) ?? state.holes[0];
    if (state.phase === 'ready') {
      const portrait = this.viewportW / this.viewportH < 0.9;
      this.focusX = portrait ? 2.2 : 12;
      this.focusZ = portrait ? 9.2 : 4;
      this.cameraDist = portrait ? 74 : 112;
    } else {
      this.focusX = player.x;
      this.focusZ = player.z;
      this.cameraDist = 27 + player.r * 7.4;
    }
  }

  private startSink(view: EntityView, e: Extract<SimEvent, { type: 'eat' }>): void {
    const def = view.def;
    const rt = this.entityRuntime.get(def.id);
    if (!rt) return;
    if (view.occluded) view.setOccluded(false);
    let dur = 0.38;
    let depth = 1.4;
    let spin = 7.5;
    let tip = 0.85;
    if (e.kind === 'landmark') {
      dur = 1.05;
      depth = 6.0;
      spin = 2.1;
      tip = 0.5;
    } else if (e.kind === 'tall') {
      dur = 0.76;
      depth = 5.4;
      spin = 2.6;
      tip = 0.6;
    } else if (e.kind === 'building') {
      dur = 0.66;
      depth = 4.2;
      spin = 3.0;
      tip = 0.62;
    } else if (e.kind === 'house') {
      dur = 0.56;
      depth = 2.8;
      spin = 4.2;
      tip = 0.72;
    } else if (e.kind === 'tree') {
      dur = 0.5;
      depth = 2.0;
      spin = 6.0;
      tip = 0.9;
    } else if (e.kind === 'car') {
      dur = 0.44;
      depth = 1.7;
      spin = 7.5;
      tip = 0.7;
    } else if (e.kind === 'gold') {
      dur = 0.5;
      depth = 1.8;
      spin = 8.5;
      tip = 0.6;
    } else if (e.kind === 'cargo') {
      dur = 0.72;
      depth = 4.6;
      spin = 3.1;
      tip = 0.62;
    } else if (e.kind === 'drop') {
      dur = 0.46;
      depth = 1.9;
      spin = 8.2;
      tip = 0.7;
    } else if (e.kind === 'prop') {
      dur = 0.38;
      depth = 1.4 + Math.min(1.4, e.size * 0.35);
      spin = 8.0;
      tip = 0.85;
    }
    view.group.visible = true;
    view.group.scale.setScalar(1);
    rt.sink = {
      t: 0,
      dur,
      fromX: view.group.position.x,
      fromY: view.group.position.y,
      fromZ: view.group.position.z,
      fromRotY: view.group.rotation.y,
      fromScale: 1,
      toX: e.toX,
      toZ: e.toZ,
      spinDir: hashId(def.id) % 2 === 0 ? 1 : -1,
      spin,
      depth,
      tip,
      kind: e.kind,
    };
    rt.simActive = false;
    rt.pop = 0;
    view.group.rotation.x = 0;
    view.group.rotation.z = 0;
  }

  private spawnEatFx(e: Extract<SimEvent, { type: 'eat' }>, state: SimState, localHoleId: string): void {
    const hole = state.holes.find((h) => h.id === e.holeId);
    if (!hole) return;
    const colors = [e.color, e.color2 ?? '#fff1c0', '#fff6dc'];
    if (e.kind === 'landmark' || e.kind === 'gold') colors.push('#ffd23f', '#ff7a3d');
    let count = 7;
    if (e.kind === 'tree') count = 12;
    else if (e.kind === 'car') count = 10;
    else if (e.kind === 'house') count = 18;
    else if (e.kind === 'building') count = 22;
    else if (e.kind === 'tall') count = 28;
    else if (e.kind === 'landmark') count = 50;
    else if (e.kind === 'gold') count = 28;
    else if (e.kind === 'cargo') count = 30;
    else if (e.kind === 'drop') count = 18;
    else if (e.kind === 'prop') count = Math.min(14, 5 + Math.round(e.size * 4));

    const gy = surfaceY(hole.x, hole.z);
    const sizeBase = e.kind === 'landmark' ? 0.42 : e.kind === 'gold' || e.kind === 'cargo' || e.kind === 'drop' ? 0.36 : Math.min(0.34, 0.14 + e.size * 0.07);
    this.fx.burst(e.x, surfaceY(e.x, e.z) + 0.2, e.z, colors, count, {
      speed: e.kind === 'landmark' ? 8 : 2.8 + e.size * 1.1,
      up: 2.8 + Math.min(3.4, e.size * 1.0),
      size: sizeBase,
      life: 0.55 + Math.min(0.45, e.size * 0.09),
      gravity: 12,
      radius: Math.min(2.6, 0.3 + e.size * 0.55),
    });
    // a few bright sparks right at the rim
    this.fx.burst(hole.x, gy + 0.25, hole.z, [e.color, '#fff4c8', e.color2 ?? '#ffe066'], e.kind === 'ped' ? 4 : 8, {
      speed: 2.2 + hole.r * 0.4,
      up: 3.4,
      size: 0.2,
      life: 0.5,
      gravity: 9,
      radius: hole.r * 0.6,
    });
    const ringFrom = Math.max(0.35, hole.r * 0.55);
    const ringTo = hole.r + Math.max(0.7, e.size * 0.85);
    this.fx.ring(hole.x, gy + 0.08, hole.z, e.color, ringFrom, ringTo, 0.42, 0.85);
    // Online: only the local player's own eats shake this camera; remote eats keep world FX only.
    const allowShake = !isOnlineRound(state) || e.holeId === localHoleId;
    if (e.kind === 'landmark') {
      this.fx.ring(e.x, surfaceY(e.x, e.z) + 0.15, e.z, '#ffe066', Math.max(1.2, e.size * 0.5), e.size * 2.6, 0.85, 0.9);
      this.fx.ring(e.x, surfaceY(e.x, e.z) + 0.15, e.z, '#ff7a9c', Math.max(1.0, e.size * 0.35), e.size * 2.0, 0.65, 0.8);
      if (allowShake) this.shake = Math.max(this.shake, 0.26);
    } else if (e.kind === 'tall' || e.kind === 'building') {
      if (allowShake) this.shake = Math.max(this.shake, 0.12 + e.size * 0.02);
    } else if (e.kind === 'house') {
      if (allowShake) this.shake = Math.max(this.shake, 0.07);
    }
  }

  private spawnPickupFx(type: PickupType, x: number, z: number, r: number): void {
    const map: Record<PickupType, string[]> = {
      magnet: ['#ff5b9e', '#ffd6e7', '#ffffff'],
      boost: ['#ffcf3d', '#ff8a1f', '#fff6d6'],
      double: ['#5be1ff', '#2aa7ec', '#ffffff'],
    };
    const gy = surfaceY(x, z);
    this.fx.burst(x, gy + 0.8, z, map[type], 20, {
      speed: 4.8,
      up: 4.2,
      size: 0.25,
      life: 0.7,
      gravity: 10,
      radius: 0.35,
    });
    this.fx.ring(x, gy + 0.1, z, PICKUP_COLORS[type], 0.6, 2.8 + r * 0.4, 0.5, 0.9);
    this.fx.ring(x, gy + 0.1, z, '#ffffff', 0.4, 1.9, 0.34, 0.8);
  }

  private startHoleAbsorb(holeId: string, toX: number, toZ: number, ev: Extract<SimEvent, { type: 'holeEat' }>, localHoleId: string): void {
    const hv = this.holeViews.get(holeId);
    const state = this.state;
    if (!hv || !state) return;
    const h = state.holes.find((x) => x.id === holeId);
    if (!h) return;
    this.holeAnims.set(holeId, {
      t: 0,
      dur: 0.55,
      fromX: hv.container.position.x,
      fromY: hv.container.position.y,
      fromZ: hv.container.position.z,
      fromR: h.r,
      toX,
      toZ,
      spinDir: hashId(holeId) % 2 === 0 ? 1 : -1,
    });
    this.fx.burst(ev.x, surfaceY(ev.x, ev.z) + 0.4, ev.z, [ev.color, ev.color2, '#ffffff', '#ffe066'], 24, {
      speed: 5.2,
      up: 4.4,
      size: 0.3,
      life: 0.75,
      gravity: 10,
      radius: Math.min(2.2, h.r * 0.5),
    });
    this.fx.ring(ev.x, surfaceY(ev.x, ev.z) + 0.1, ev.z, ev.color, Math.max(0.7, h.r * 0.5), Math.max(2.4, h.r * 2.3), 0.6, 0.9);
    this.fx.ring(ev.x, surfaceY(ev.x, ev.z) + 0.12, ev.z, ev.color2, Math.max(0.5, h.r * 0.3), Math.max(1.8, h.r * 1.6), 0.42, 0.85);
    const shake = holeEatShakeAmount(ev, localHoleId, isOnlineRound(state));
    if (shake > 0) this.shake = Math.max(this.shake, shake);
  }

  /** Per-frame sync: events trigger transient effects; rendering always reads sim state. */
  sync(state: SimState, events: SimEvent[], worldDt: number, ambientDt = worldDt): void {
    if (!this.hasRound || this.loadedRound !== state.roundId) this.loadRound(state);
    this.state = state;
    this.ambientTime += ambientDt;
    this.worldTime += worldDt;
    const t = this.ambientTime;
    // Local player's hole id: 'player' offline, the server-assigned playerId online (never hard-code 'player').
    const localHoleId = localHoleIdOf(state);

    // ---- events -> animations & particles ---------------------------------
    for (const ev of events) {
      if (ev.type === 'eat') {
        const view = this.views.get(ev.entityId);
        if (view) this.startSink(view, ev);
        this.spawnEatFx(ev, state, localHoleId);
        if (ev.holeId === localHoleId) this.holeViews.get(localHoleId)?.triggerPulse();
      } else if (ev.type === 'holeEat') {
        this.startHoleAbsorb(ev.victimId, ev.toX, ev.toZ, ev, localHoleId);
        this.holeViews.get(ev.eaterId)?.triggerPulse();
      } else if (ev.type === 'pickup') {
        this.spawnPickupFx(ev.pickupType, ev.x, ev.z, state.holes.find((h) => h.isHuman)?.r ?? 1);
        if (ev.holeId === localHoleId) this.holeViews.get(localHoleId)?.triggerPulse();
      } else if (ev.type === 'levelUp') {
        const h = state.holes.find((x) => x.id === ev.holeId);
        if (h) {
          const gy = surfaceY(h.x, h.z);
          const hv = this.holeViews.get(h.id);
          hv?.triggerPulse();
          this.fx.ring(h.x, gy + 0.1, h.z, h.colorA, h.r * 0.7, h.r * 3.8 + 2.2, 0.75, 0.95);
          this.fx.ring(h.x, gy + 0.1, h.z, h.colorB, h.r * 0.5, h.r * 2.9 + 1.4, 0.55, 0.9);
          this.fx.ring(h.x, gy + 0.1, h.z, '#ffffff', h.r * 0.9, h.r * 2.2, 0.36, 0.8);
          this.fx.burst(h.x, gy + 0.6, h.z, [h.colorA, h.colorB, h.colorC, '#ffffff'], 26, {
            speed: 5.6,
            up: 6.2,
            size: 0.3,
            life: 0.85,
            gravity: 9,
            radius: h.r * 0.7,
          });
          // Online: remote player / fill-in AI level-ups keep their world light FX but never shake locally.
          if (!isOnlineRound(state) || ev.holeId === localHoleId) this.shake = Math.max(this.shake, 0.2);
        }
      } else if (ev.type === 'tooBig') {
        const h = state.holes.find((x) => x.isHuman);
        if (h) {
          const def = this.layout?.entityMap[ev.entityId];
          const gy = surfaceY(h.x, h.z);
          this.fx.burst((h.x + ev.x) / 2, gy + 0.45, (h.z + ev.z) / 2, ['#ffffff', '#ffe4b0', '#d8e4f2'], 5, {
            speed: 1.8,
            up: 2.0,
            size: 0.16,
            life: 0.35,
            gravity: 6,
            radius: 0.4,
          });
          void def;
          this.shake = Math.max(this.shake, 0.06);
        }
      } else if (ev.type === 'playerRespawn' || ev.type === 'holeRespawn') {
        const id = ev.type === 'playerRespawn' ? localHoleId : ev.holeId;
        const h = state.holes.find((x) => x.id === id);
        const hv = this.holeViews.get(id);
        this.holeAnims.delete(id);
        if (h && hv) {
          const gy = surfaceY(ev.x, ev.z) + 0.03;
          hv.resetForRound(ev.x, ev.z, ev.r, gy);
          hv.triggerPulse();
          this.fx.ring(ev.x, gy, ev.z, h.colorA, ev.r * 0.5, ev.r * 3.6 + 1.8, 0.65, 0.9);
          this.fx.ring(ev.x, gy, ev.z, '#bff8ff', ev.r * 0.7, ev.r * 2.6 + 1.2, 0.5, 0.8);
          this.fx.burst(ev.x, gy + 0.4, ev.z, [h.colorA, h.colorB, '#ffffff'], 16, {
            speed: 3.8,
            up: 4.4,
            size: 0.24,
            life: 0.6,
            gravity: 8,
            radius: ev.r * 0.5,
          });
        }
      } else if (ev.type === 'goldRushStart') {
        this.fx.ring(state.holes[0].x, surfaceY(state.holes[0].x, state.holes[0].z) + 0.1, state.holes[0].z, '#ffe066', 1, 7, 0.8, 0.9);
      } else if (ev.type === 'lateWarn') {
        this.fx.ring(state.holes[0].x, surfaceY(state.holes[0].x, state.holes[0].z) + 0.1, state.holes[0].z, '#ffb347', 1, 6, 0.7, 0.9);
      } else if (ev.type === 'lateDrop') {
        for (const d of ev.drops) {
          const gy = surfaceY(d.x, d.z);
          const cargo = d.kind === 'cargo';
          this.fx.ring(d.x, gy + 0.1, d.z, cargo ? '#ffb347' : '#4fe1ff', 0.5, cargo ? 4.6 : 2.2, 0.65, 0.9);
          this.fx.burst(d.x, gy + 0.5, d.z, cargo ? ['#ffb347', '#fff1c1', '#ff7a6e'] : ['#4fe1ff', '#ffffff', '#ffd166'], cargo ? 20 : 10, {
            speed: cargo ? 5.2 : 3.6, up: cargo ? 5.6 : 4.2, size: cargo ? 0.28 : 0.2, life: 0.65, gravity: 10, radius: cargo ? 1.6 : 0.6,
          });
        }
        this.shake = Math.max(this.shake, 0.14);
      } else if (ev.type === 'goldRushEnd') {
        for (const id of [...this.views.keys()]) {
          if (!id.startsWith('gold_')) continue;
          const rt = this.entityRuntime.get(id);
          const st = state.entities[id];
          if (rt?.simActive && st) {
            const gy = surfaceY(st.x, st.z);
            this.fx.burst(st.x, gy + 0.7, st.z, ['#ffd23f', '#fff3b0', '#ff9f2e'], 8, {
              speed: 3.2, up: 3.6, size: 0.22, life: 0.5, gravity: 8, radius: 0.4,
            });
          }
        }
      }
    }

    // ---- entities ---------------------------------------------------------
    for (const def of this.layout?.entities ?? []) {
      const view = this.views.get(def.id);
      const rt = this.entityRuntime.get(def.id);
      if (!view || !rt) continue;
      const st = state.entities[def.id];

      if (rt.sink) {
        rt.sink.t += worldDt;
        const k = Math.min(1, rt.sink.t / rt.sink.dur);
        const s = rt.sink;
        const group = view.group;
        const eOut = easeOutCubic(k);
        group.position.x = lerp(s.fromX, s.toX, k * k);
        group.position.z = lerp(s.fromZ, s.toZ, k * k);
        group.position.y = s.fromY + Math.sin(k * Math.PI) * 0.35 * Math.min(2.5, 0.5 + s.fromScale) - s.depth * Math.pow(k, 2.4);
        group.rotation.y = s.fromRotY + s.spinDir * k * s.spin;
        group.rotation.x = s.spinDir * k * s.tip;
        group.rotation.z = s.spinDir * k * s.tip * 0.65;
        const sc = s.fromScale * (1 - 0.84 * Math.pow(k, 1.7));
        group.scale.setScalar(Math.max(0.03, sc));
        void eOut;
        if (k >= 1) {
          rt.sink = null;
          group.visible = false;
          group.scale.setScalar(1);
          group.rotation.x = 0;
          group.rotation.z = 0;
        }
        continue;
      }

      if (st.active) {
        if (!rt.simActive) {
          rt.simActive = true;
          rt.pop = 0.34;
          view.group.visible = true;
          view.group.scale.setScalar(0.05);
          // y snaps to the new spawn surface when reactivated
          rt.ySmooth = surfaceY(st.x, st.z);
          view.resetVisual?.();
        } else if (!view.group.visible) {
          view.group.visible = true;
        }
        view.group.position.x = st.x;
        view.group.position.z = st.z;
        const targetY = surfaceY(st.x, st.z);
        rt.ySmooth += (targetY - rt.ySmooth) * Math.min(1, Math.max(0, worldDt) * 14);
        view.group.position.y = rt.ySmooth;
        view.group.rotation.y = st.rotY;
        if (rt.pop > 0) {
          rt.pop = Math.max(0, rt.pop - Math.max(0, worldDt));
          const pk = 1 - rt.pop / 0.34;
          view.group.scale.setScalar(Math.max(0.04, 0.1 + 0.9 * easeOutCubic(pk)));
        } else if (view.group.scale.x !== 1) {
          view.group.scale.setScalar(1);
        }
        if (st.grabbed && def.kind !== 'ped' && def.kind !== 'car') {
          view.group.rotation.z = Math.sin(t * 17 + st.x * 1.3 + st.z) * 0.055;
          view.group.rotation.x = Math.cos(t * 15 + st.z * 0.9) * 0.05;
        } else {
          view.group.rotation.x = 0;
          view.group.rotation.z = 0;
        }
        view.update?.(t, worldDt, st, state);
        if (view.target) {
          view.setTargetVisible?.(state.mode === 'landmark' && state.phase === 'playing' && def.kind === 'landmark');
        }
      } else {
        // freshly-ended gold crates may have been visible before this frame; the event loop
        // already emitted their sparkle puff, so just hide.
        rt.simActive = false;
        rt.pop = 0;
        view.group.visible = false;
        view.group.scale.setScalar(1);
        view.group.rotation.x = 0;
        view.group.rotation.z = 0;
      }
    }

    // hide landmark targets when round ends or mode is race
    for (const lv of this.landmarkViews) {
      if (state.mode !== 'landmark' || state.phase !== 'playing') lv.setTargetVisible?.(false);
    }

    // ---- pickups ----------------------------------------------------------
    for (const pdef of this.layout?.pickups ?? []) {
      const pv = this.pickupViews.get(pdef.id);
      if (pv) pv.sync(state.pickups[pdef.id].active, t);
    }

    // ---- holes ------------------------------------------------------------
    for (const hole of state.holes) {
      const hv = this.holeViews.get(hole.id);
      if (!hv) continue;
      const anim = this.holeAnims.get(hole.id);
      if (anim) {
        anim.t += worldDt;
        const k = Math.min(1, anim.t / anim.dur);
        const body = hv.body;
        hv.container.position.x = lerp(anim.fromX, anim.toX, k * k);
        hv.container.position.z = lerp(anim.fromZ, anim.toZ, k * k);
        hv.container.position.y = anim.fromY + Math.sin(k * Math.PI) * 0.5 - k * k * 1.2;
        body.scale.setScalar(anim.fromR * Math.max(0.03, Math.pow(1 - k, 1.5)));
        body.rotation.z = anim.spinDir * k * 4.8;
        body.rotation.x = k * 0.9;
        hv.label.visible = false;
        if (k >= 1) {
          this.holeAnims.delete(hole.id);
          hv.setHidden(true);
        }
        continue;
      }
      if (hole.alive) {
        const showLabel = state.phase === 'playing' || (state.phase === 'ready' && hole.isHuman);
        hv.update(worldDt, t, hole, surfaceY(hole.x, hole.z), state.now, showLabel);
      } else {
        hv.setHidden(true);
      }
    }

    // ---- late-drop telegraph markers ----------------------------------------
    if (this.lateMarkerGroup) {
      const show = state.mode === 'race' && state.phase === 'playing' && state.lateWarned && !state.lateSpawned;
      this.lateMarkerGroup.visible = show;
      if (show) {
        for (let i = 0; i < this.lateMarkerPulse.length; i++) {
          const sc = 1 + 0.1 * Math.sin(t * 4.2 + i * 1.3);
          this.lateMarkerPulse[i].scale.setScalar(sc);
        }
      }
    }

    if (this.onlineGoldGroup && this.onlineGoldGroup.visible) {
      for (let i = 0; i < this.onlineGoldPulse.length; i++) {
        this.onlineGoldPulse[i].scale.setScalar(1 + 0.1 * Math.sin(t * 4.4 + i * 1.7));
      }
    }

    // ---- ambient extras ---------------------------------------------------
    this.fx.update(worldDt);
    this.baseWorld.update(t, ambientDt);

    // golden sparkles drifting from crates during gold rush
    if (state.goldRushActive && state.phase === 'playing' && t >= this.goldSparkAt) {
      this.goldSparkAt = t + 0.05;
      const crates = (this.layout?.entities ?? []).filter((d) => d.kind === 'gold' && state.entities[d.id].active);
      if (crates.length > 0) {
        const def = crates[Math.floor(Math.random() * crates.length)];
        const st = state.entities[def.id];
        const gy = surfaceY(st.x, st.z);
        this.fx.emit(st.x + (Math.random() - 0.5) * 1.2, gy + 0.9 + Math.random() * 0.7, st.z + (Math.random() - 0.5) * 1.2, (Math.random() - 0.5) * 0.8, 1.5 + Math.random() * 1.2, (Math.random() - 0.5) * 0.8, Math.random() < 0.5 ? '#ffe066' : '#fff7c8', 0.18 + Math.random() * 0.1, 0.7, -0.5, 0.4);
      }
    }

    // ---- camera, light and occlusion --------------------------------------
    this.updateCamera(state, ambientDt);
    this.updateLighting(state);
    this.updateOcclusion(state, ambientDt);
  }

  private updateCamera(state: SimState, dt: number): void {
    const player = state.holes.find((h) => h.isHuman) ?? state.holes[0];
    let desiredFocusX = this.focusX;
    let desiredFocusZ = this.focusZ;
    let desiredDist = this.cameraDist;
    let az: number;
    if (state.phase === 'ready') {
      const portrait = this.viewportW / this.viewportH < 0.9;
      if (portrait) {
        // Portrait phones: frame the hero hole in the clear strip beneath the title block.
        desiredFocusX = 2.2;
        desiredFocusZ = 9.2;
        desiredDist = 74;
        az = -0.42 + Math.sin(this.ambientTime * 0.06) * 0.03;
      } else {
        // Wide screens: show the city, the beach ribbon and the open sea on the right.
        desiredFocusX = 12;
        desiredFocusZ = 4;
        desiredDist = 112;
        az = -0.88 + Math.sin(this.ambientTime * 0.06) * 0.035;
      }
    } else {
      const lead = player.alive ? 0.2 : 0;
      desiredFocusX = player.x + player.vx * lead;
      desiredFocusZ = player.z + player.vz * lead;
      desiredDist = 27 + player.r * 7.4 + (player.boostUntil > state.now ? 1.2 : 0);
      az = 0.72;
    }
    const k = state.phase === 'ready' ? 1 : 1 - Math.exp(-dt * 5.0);
    this.focusX += (desiredFocusX - this.focusX) * k;
    this.focusZ += (desiredFocusZ - this.focusZ) * k;
    this.cameraDist += (desiredDist - this.cameraDist) * (state.phase === 'ready' ? 1 : 1 - Math.exp(-dt * 3.0));

    const elev = CAMERA_ELEV;
    this.cameraDir.set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev));
    const lookY = state.phase === 'ready' ? 0.8 : 0.9;
    this.camera.position.set(
      this.focusX + this.cameraDir.x * this.cameraDist,
      lookY + this.cameraDir.y * this.cameraDist,
      this.focusZ + this.cameraDir.z * this.cameraDist,
    );
    this.camera.lookAt(this.focusX, lookY, this.focusZ);
    this.camera.updateMatrixWorld();

    if (this.shake > 0.002) {
      this.shake *= Math.pow(0.0025, dt);
      const amp = this.shake * 1.4;
      this.camera.position.x += Math.sin(this.ambientTime * 83) * amp;
      this.camera.position.y += Math.sin(this.ambientTime * 97 + 1.3) * amp;
      this.camera.position.z += Math.cos(this.ambientTime * 71) * amp;
      this.camera.lookAt(this.focusX, lookY, this.focusZ);
    } else {
      this.shake = 0;
    }
  }

  private updateLighting(state: SimState): void {
    const player = state.holes.find((h) => h.isHuman) ?? state.holes[0];
    const menu = state.phase === 'ready';
    const half = menu ? 78 : Math.min(72, 21 + player.r * 9.2);
    const cx = menu ? 10 : this.focusX;
    const cz = menu ? 4 : this.focusZ;
    const shadow = this.sun.shadow;
    shadow.camera.left = -half;
    shadow.camera.right = half;
    shadow.camera.top = half;
    shadow.camera.bottom = -half;
    shadow.camera.near = 1;
    shadow.camera.far = 230;
    shadow.camera.updateProjectionMatrix();
    this.sun.position.set(cx + SUN_OFFSET.x, SUN_OFFSET.y, cz + SUN_OFFSET.z);
    this.sun.target.position.set(cx, 0, cz);
    this.sun.target.updateMatrixWorld();
  }

  private updateOcclusion(state: SimState, dt: number): void {
    if (state.phase === 'ready') {
      // clear all fades in the menu / attract scene
      if (this.occludedUntil.size > 0) {
        this.occludedUntil.clear();
        for (const b of this.occluderBoxes) b.view.setOccluded(false);
      }
      return;
    }
    this.occlCheckAt -= dt;
    const player = state.holes.find((h) => h.isHuman) ?? state.holes[0];
    const checkNow = this.occlCheckAt <= 0;
    if (checkNow && player.alive) {
      this.occlCheckAt = 0.09;
      // camera right vector on the ground plane
      this.tmpRight.setFromMatrixColumn(this.camera.matrixWorld, 0);
      this.tmpRight.y = 0;
      if (this.tmpRight.lengthSq() < 1e-6) this.tmpRight.set(1, 0, 0);
      this.tmpRight.normalize();
      const ox = this.camera.position.x;
      const oy = this.camera.position.y;
      const oz = this.camera.position.z;
      const sampleOffsets = [-0.62, 0, 0.62];
      for (const b of this.occluderBoxes) {
        const rt = this.entityRuntime.get(b.id);
        if (!rt || !rt.simActive || rt.sink) continue;
        let blocks = false;
        for (const off of sampleOffsets) {
          const tx = player.x + this.tmpRight.x * off * Math.max(1, player.r);
          const tz = player.z + this.tmpRight.z * off * Math.max(1, player.r);
          const ty = 0.65;
          let dx = tx - ox;
          let dy = ty - oy;
          let dz = tz - oz;
          const dist = Math.hypot(dx, dy, dz);
          if (dist < 1e-4) continue;
          dx /= dist;
          dy /= dist;
          dz /= dist;
          const tEntry = rayBoxEntry(ox, oy, oz, dx, dy, dz, b);
          if (tEntry < dist - 1.2) {
            blocks = true;
            break;
          }
        }
        if (blocks) this.occludedUntil.set(b.id, this.ambientTime + 0.24);
      }
    }
    for (const b of this.occluderBoxes) {
      const should = (this.occludedUntil.get(b.id) ?? -1) > this.ambientTime;
      if (b.view.occluded !== should) b.view.setOccluded(should);
    }
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  screenToGround(clientX: number, clientY: number): { x: number; z: number } | null {
    const ndcX = (clientX / this.viewportW) * 2 - 1;
    const ndcY = -(clientY / this.viewportH) * 2 + 1;
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
    const t = -ray.ray.origin.y / ray.ray.direction.y;
    if (t <= 0 || !Number.isFinite(t)) return null;
    return {
      x: ray.ray.origin.x + ray.ray.direction.x * t,
      z: ray.ray.origin.z + ray.ray.direction.z * t,
    };
  }

  /** Project a world-space point to CSS pixels of the viewport. */
  worldToScreen(x: number, y: number, z: number): { x: number; y: number; visible: boolean } {
    const v = new THREE.Vector3(x, y, z).project(this.camera);
    return {
      x: (v.x * 0.5 + 0.5) * this.viewportW,
      y: (-v.y * 0.5 + 0.5) * this.viewportH,
      visible: v.z > -1 && v.z < 1,
    };
  }

  /** Debug / test helpers. */
  getCameraInfo(): { x: number; y: number; z: number; dist: number; focusX: number; focusZ: number } {
    return {
      x: this.camera.position.x,
      y: this.camera.position.y,
      z: this.camera.position.z,
      dist: this.cameraDist,
      focusX: this.focusX,
      focusZ: this.focusZ,
    };
  }

  getViewIds(): string[] {
    return [...this.views.keys()];
  }

  getEntityScreenInfo(id: string): { visible: boolean; x: number; y: number; occluded: boolean } | null {
    const v = this.views.get(id);
    if (!v) return null;
    const p = v.group.position;
    const s = this.worldToScreen(p.x, p.y + 1, p.z);
    return { visible: v.group.visible, x: s.x, y: s.y, occluded: v.occluded };
  }

  getHoleView(id: string): HoleView | undefined {
    return this.holeViews.get(id);
  }

  /** Scene-graph audit for restart/leak checks: what round-owned views are currently loaded. */
  getDebugAudit(): { viewIds: string[]; pickupIds: string[]; objectsChildren: number; lateMarkers: number; onlineGoldMarkers: { visible: boolean; count: number } } {
    return {
      viewIds: [...this.views.keys()].sort(),
      pickupIds: [...this.pickupViews.keys()].sort(),
      objectsChildren: this.objectsLayer.children.length,
      lateMarkers: this.lateMarkerPulse.length,
      onlineGoldMarkers: {
        visible: Boolean(this.onlineGoldGroup && this.onlineGoldGroup.visible),
        count: this.onlineGoldPulse.length,
      },
    };
  }

  /** Read-only rig values of a pedestrian animation, used by automated pose checks. */
  getPedDebug(id: string): ReturnType<NonNullable<EntityView['pedDebug']>> | null {
    return this.views.get(id)?.pedDebug?.() ?? null;
  }
}
