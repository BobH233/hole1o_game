import * as THREE from 'three';
import type { HoleDef, HoleState } from '../sim/types';
import { holeLabelTexture, type LabelStyle } from './textures';

const DISK_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const DISK_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform float uTime;
  uniform float uPulse;
  uniform float uPlayer;
  uniform vec3 uColA;
  uniform vec3 uColB;
  uniform vec3 uColC;

  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float d = length(p);
    if (d > 1.0) discard;
    float a = atan(p.y, p.x);
    float sway = uTime * (1.0 + uPulse * 1.8);

    // rainbow / duotone rim palette
    vec3 rim;
    if (uPlayer > 0.5) {
      float t = 0.5 + 0.5 * sin(a * 1.0 + sway * 0.8);
      float t2 = 0.5 + 0.5 * sin(a * 2.0 - sway * 0.55 + 2.1);
      rim = mix(uColA, uColB, smoothstep(0.15, 0.85, t));
      rim = mix(rim, uColC, smoothstep(0.55, 0.95, t2) * 0.85);
    } else {
      rim = mix(uColA, uColB, 0.5 + 0.5 * sin(a * 2.0 + sway * 1.2));
    }

    // abyssal depth
    float depth = smoothstep(0.0, 0.92, d);
    vec3 col = mix(vec3(0.003, 0.004, 0.018), vec3(0.025, 0.035, 0.11), depth);
    col = mix(col, vec3(0.07, 0.08, 0.22) * (0.5 + 0.5 * length(rim)), depth * depth);

    // three spiral arms spiralling inward
    float armPhase = a * 3.0 - log(d + 0.055) * 3.6 + uTime * (uPlayer > 0.5 ? 5.2 : 4.1);
    float arm = 0.5 + 0.5 * sin(armPhase);
    float band = smoothstep(0.55, 1.0, arm) * smoothstep(0.05, 0.42, d) * (1.0 - smoothstep(0.76, 0.9, d));
    col += rim * band * (0.34 + 0.42 * d);

    // secondary fine streaks
    float streak = 0.5 + 0.5 * sin(a * 5.0 + log(d + 0.08) * 5.0 - uTime * 6.2);
    col += rim * smoothstep(0.74, 1.0, streak) * smoothstep(0.2, 0.6, d) * (1.0 - smoothstep(0.8, 0.9, d)) * 0.38;

    // glowing inner lip
    float lip = smoothstep(0.7, 0.84, d) * (1.0 - smoothstep(0.9, 0.99, d));
    col += rim * lip * 1.55;
    col += vec3(1.0) * smoothstep(0.88, 0.955, d) * (1.0 - smoothstep(0.965, 1.0, d)) * (uPlayer > 0.5 ? 0.65 : 0.45);
    col += rim * uPulse * smoothstep(0.2, 0.95, d) * 0.7;

    float alpha = smoothstep(1.0, 0.955, d) * (0.93 + 0.07 * smoothstep(0.7, 1.0, d));
    gl_FragColor = vec4(col, alpha);
  }
`;

function luminance(hex: string): number {
  const c = new THREE.Color(hex);
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

export class HoleView {
  readonly def: HoleDef;
  readonly container: THREE.Group;
  readonly body: THREE.Group;
  readonly label: THREE.Sprite;
  readonly shield: THREE.Group;

  private readonly material: THREE.ShaderMaterial;
  private readonly disk: THREE.Mesh;
  private readonly rim: THREE.Mesh;
  private readonly accentRim: THREE.Mesh;
  private readonly innerLip: THREE.Mesh;
  private readonly arcGroup: THREE.Group;
  private readonly sparkGroup: THREE.Group;
  /** P10 counterfactual disguise: neutral cardboard box shown instead of the hole visuals. */
  private readonly boxGroup: THREE.Group;
  private pulse = 0;
  private ySmooth = 0;
  private hidden = false;
  private boxDisguised = false;
  /** Attract-scene only visual magnifier so the hero hole reads clearly on the title screen. */
  private attractScale = 1;

  constructor(def: HoleDef) {
    this.def = def;
    this.container = new THREE.Group();
    this.container.name = `hole:${def.id}`;
    this.body = new THREE.Group();
    this.container.add(this.body);

    const colA = new THREE.Color(def.colorA);
    const colB = new THREE.Color(def.colorB);
    const colC = new THREE.Color(def.colorC);
    const light = luminance(def.colorA) > 0.42;
    const lightB = luminance(def.colorB) > 0.42;

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uPulse: { value: 0 },
        uPlayer: { value: def.isHuman ? 1 : 0 },
        uColA: { value: colA },
        uColB: { value: colB },
        uColC: { value: colC },
      },
      vertexShader: DISK_VERT,
      fragmentShader: DISK_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const disk = new THREE.Mesh(new THREE.PlaneGeometry(2.06, 2.06), this.material);
    disk.name = 'hole-disk';
    disk.rotation.x = -Math.PI / 2;
    disk.position.y = 0.025;
    disk.renderOrder = 2;
    this.disk = disk;
    this.body.add(disk);

    // Raised glossy rim gives the hole real toy-like thickness.
    const rimColor = new THREE.Color(def.colorA);
    const rimMat = new THREE.MeshBasicMaterial({ color: rimColor, toneMapped: false });
    this.rim = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.07, 12, 72), rimMat);
    this.rim.rotation.x = Math.PI / 2;
    this.rim.position.y = 0.12;
    this.rim.castShadow = true;
    this.body.add(this.rim);

    this.accentRim = new THREE.Mesh(
      new THREE.TorusGeometry(1.055, 0.026, 8, 72),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(def.colorB), toneMapped: false }),
    );
    this.accentRim.rotation.x = Math.PI / 2;
    this.accentRim.position.y = 0.065;
    this.body.add(this.accentRim);

    const innerLip = new THREE.Mesh(
      new THREE.TorusGeometry(0.83, 0.022, 6, 56),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(def.isHuman ? def.colorC : def.colorB),
        transparent: true,
        opacity: 0.8,
        toneMapped: false,
      }),
    );
    innerLip.rotation.x = Math.PI / 2;
    innerLip.position.y = 0.045;
    this.innerLip = innerLip;
    this.body.add(innerLip);

    // Three rotating arc highlights: the player's signature multi-colour crown.
    this.arcGroup = new THREE.Group();
    this.body.add(this.arcGroup);
    if (def.isHuman) {
      const colors = [def.colorA, def.colorB, def.colorC];
      for (let i = 0; i < 3; i++) {
        const arc = new THREE.Mesh(
          new THREE.TorusGeometry(1.115, 0.038, 8, 22, 1.05),
          new THREE.MeshBasicMaterial({ color: new THREE.Color(colors[i]), toneMapped: false }),
        );
        arc.rotation.x = Math.PI / 2;
        arc.rotation.z = (i * Math.PI * 2) / 3;
        arc.position.y = 0.135;
        this.arcGroup.add(arc);
      }
    } else {
      const arc = new THREE.Mesh(
        new THREE.TorusGeometry(1.115, 0.03, 8, 20, 0.85),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(def.colorB), toneMapped: false }),
      );
      arc.rotation.x = Math.PI / 2;
      arc.position.y = 0.12;
      this.arcGroup.add(arc);
    }

    // Orbiting sparkles around the rim (single instanced draw call).
    this.sparkGroup = new THREE.Group();
    const sparkCount = def.isHuman ? 12 : 8;
    const sparks = new THREE.InstancedMesh(
      new THREE.OctahedronGeometry(def.isHuman ? 0.05 : 0.042, 0),
      new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
      sparkCount,
    );
    const m = new THREE.Matrix4();
    const palette = [colA, colB, colC];
    for (let i = 0; i < sparkCount; i++) {
      const a = (i / sparkCount) * Math.PI * 2;
      const rad = 1.02 + (i % 3) * 0.035;
      m.makeTranslation(Math.cos(a) * rad, 0.16 + (i % 2) * 0.07, Math.sin(a) * rad);
      sparks.setMatrixAt(i, m);
      sparks.setColorAt(i, palette[i % palette.length]);
    }
    sparks.instanceMatrix.needsUpdate = true;
    if (sparks.instanceColor) sparks.instanceColor.needsUpdate = true;
    this.sparkGroup.add(sparks);
    this.body.add(this.sparkGroup);

    // P10 disguise model: one identical cardboard box for every opponent, scaled with the real hole
    // radius via `body.scale` so danger size is preserved. Neutral materials only (no player colors
    // or extra texture resources).
    const boxGroup = new THREE.Group();
    boxGroup.name = 'box-disguise';
    boxGroup.visible = false;
    const cardboardMat = new THREE.MeshStandardMaterial({ color: 0xbf8f58, roughness: 0.92, metalness: 0 });
    const tapeMat = new THREE.MeshStandardMaterial({ color: 0xe7d2a5, roughness: 0.78, metalness: 0 });
    const edgeMat = new THREE.MeshStandardMaterial({ color: 0x9b7041, roughness: 0.95, metalness: 0 });
    const boxBody = new THREE.Mesh(new THREE.BoxGeometry(1.86, 1.05, 1.86), cardboardMat);
    boxBody.name = 'box-body';
    boxBody.position.y = 0.525;
    boxBody.castShadow = true;
    boxGroup.add(boxBody);
    const tapeLong = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.035, 1.88), tapeMat);
    tapeLong.position.y = 1.062;
    boxGroup.add(tapeLong);
    const tapeShort = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.036, 0.3), tapeMat);
    tapeShort.position.y = 1.064;
    boxGroup.add(tapeShort);
    const baseBand = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.09, 1.9), edgeMat);
    baseBand.position.y = 0.045;
    boxGroup.add(baseBand);
    this.boxGroup = boxGroup;
    this.body.add(boxGroup);

    // Shield bubble shown during start / respawn protection.
    this.shield = new THREE.Group();
    const bubble = new THREE.Mesh(
      new THREE.SphereGeometry(1.2, 22, 14),
      new THREE.MeshBasicMaterial({
        color: 0x9ff6ff,
        transparent: true,
        opacity: 0.15,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    );
    bubble.position.y = 0.12;
    this.shield.add(bubble);
    const bubbleRing = new THREE.Mesh(
      new THREE.TorusGeometry(1.16, 0.03, 8, 48),
      new THREE.MeshBasicMaterial({ color: 0xc8fbff, transparent: true, opacity: 0.85, toneMapped: false }),
    );
    bubbleRing.rotation.x = Math.PI / 2;
    bubbleRing.position.y = 0.16;
    this.shield.add(bubbleRing);
    this.shield.visible = false;
    this.body.add(this.shield);

    // Floating name marker.
    const style: LabelStyle = def.isHuman
      ? { bg: '#20264c', fg: '#fff5cf', border: def.colorC }
      : {
          bg: def.colorA,
          fg: light ? '#18203f' : '#ffffff',
          border: lightB && light ? '#ffffff' : '#fff7e0',
        };
    const tex = holeLabelTexture(def.name, style, def.isHuman);
    this.label = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: tex,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.label.renderOrder = 45;
    this.label.scale.set(def.isHuman ? 3.0 : 2.35, def.isHuman ? 1.5 : 1.18, 1);
    this.label.position.set(0, 2.9, 0);
    this.container.add(this.label);
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.container.visible = !hidden;
  }

  /**
   * P10 cardboard disguise: replace this opponent's visual model with a uniform neutral box.
   * Collision, position, real radius scale, shield and floating name label are untouched.
   */
  setBoxDisguise(active: boolean): void {
    const next = active === true;
    if (this.boxDisguised === next) return;
    this.boxDisguised = next;
    const showHole = !next;
    this.disk.visible = showHole;
    this.rim.visible = showHole;
    this.accentRim.visible = showHole;
    this.innerLip.visible = showHole;
    this.arcGroup.visible = showHole;
    this.sparkGroup.visible = showHole;
    this.boxGroup.visible = next;
  }

  isBoxDisguised(): boolean {
    return this.boxDisguised;
  }

  setAttractScale(scale: number): void {
    this.attractScale = scale;
  }

  resetForRound(x: number, z: number, r: number, groundY: number): void {
    this.hidden = false;
    this.container.visible = true;
    this.container.position.set(x, groundY, z);
    this.body.scale.setScalar(r);
    this.body.position.set(0, 0, 0);
    this.body.rotation.set(0, 0, 0);
    this.ySmooth = groundY;
    this.pulse = 0;
    this.material.uniforms.uPulse.value = 0;
  }

  triggerPulse(): void {
    this.pulse = 1;
  }

  /** Update idle swirl, pulsing rim and tracking marker. */
  update(dt: number, ambientTime: number, hole: HoleState, surfaceY: number, now: number, showLabel: boolean): void {
    if (this.hidden) return;
    const targetY = surfaceY + 0.03;
    this.ySmooth += (targetY - this.ySmooth) * Math.min(1, dt * 12);
    this.container.position.x = hole.x;
    this.container.position.z = hole.z;
    this.container.position.y = this.ySmooth;

    this.pulse = Math.max(0, this.pulse - dt * 2.6);
    const eased = 1 - Math.pow(1 - this.pulse, 3);
    const rVis = hole.r * this.attractScale;
    const targetR = rVis * (1 + eased * 0.1);
    this.body.scale.setScalar(targetR);
    this.material.uniforms.uTime.value = ambientTime;
    this.material.uniforms.uPulse.value = eased * 0.9;
    this.rim.scale.setScalar(1 + eased * 0.06);
    this.accentRim.scale.setScalar(1 + eased * 0.1);

    const speed = hole.isHuman ? 0.9 : 0.55;
    this.sparkGroup.rotation.y = ambientTime * speed;
    this.sparkGroup.position.y = Math.sin(ambientTime * 1.7) * 0.015;
    this.arcGroup.rotation.y = -ambientTime * (hole.isHuman ? 0.8 : 0.45);

    const shielded = now < hole.shieldUntil;
    this.shield.visible = shielded;
    if (shielded) {
      const p = 0.85 + Math.sin(ambientTime * 6) * 0.15;
      this.shield.scale.setScalar(1.0 + Math.sin(ambientTime * 3.2) * 0.025);
      ((this.shield.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.12 * p + 0.05;
    }

    this.label.visible = showLabel;
    if (showLabel) {
      const baseY = this.boxDisguised ? Math.max(2.55 + rVis * 0.24, rVis * 1.2 + 0.62) : 2.55 + rVis * 0.24;
      this.label.position.y = baseY + Math.sin(ambientTime * 2.6 + (hole.isHuman ? 0 : hole.x)) * 0.08;
      const labelScale = hole.isHuman ? 1 + (this.attractScale - 1) * 0.55 : 1;
      this.label.scale.set(3.0 * labelScale, 1.5 * labelScale, 1);
    }
  }
}
