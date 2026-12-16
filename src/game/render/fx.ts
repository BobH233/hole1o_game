import * as THREE from 'three';

interface Particle {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  size: number;
  gravity: number;
  drag: number;
  r: number;
  g: number;
  b: number;
}

interface Ring {
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  active: boolean;
  t: number;
  dur: number;
  fromR: number;
  toR: number;
  baseOpacity: number;
  y: number;
}

const MAX_PARTICLES = 460;

const VERT = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  attribute float aAlpha;
  uniform float uScale;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(aSize * uScale / max(0.5, -mv.z), 1.5, 96.0);
    gl_Position = projectionMatrix * mv;
  }
`;

const FRAG = /* glsl */ `
  precision highp float;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 p = gl_PointCoord - 0.5;
    float d = length(p);
    if (d > 0.5) discard;
    float core = smoothstep(0.5, 0.16, d);
    float shine = smoothstep(0.3, 0.0, length(p - vec2(-0.13, -0.13)));
    vec3 c = vColor + vec3(0.32) * shine;
    gl_FragColor = vec4(c, core * vAlpha);
    #include <colorspace_fragment>
  }
`;

export class FxSystem {
  readonly group = new THREE.Group();
  private readonly points: THREE.Points;
  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly sizes: Float32Array;
  private readonly alphas: Float32Array;
  private readonly pool: Particle[] = [];
  private cursor = 0;
  private liveParticles = 0;
  private emitPending = false;
  private readonly rings: Ring[] = [];
  private ringCursor = 0;

  constructor() {
    this.group.name = 'fx';
    this.positions = new Float32Array(MAX_PARTICLES * 3);
    this.colors = new Float32Array(MAX_PARTICLES * 3);
    this.sizes = new Float32Array(MAX_PARTICLES);
    this.alphas = new Float32Array(MAX_PARTICLES);
    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.pool.push({
        active: false,
        x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0,
        life: 0, maxLife: 1, size: 0.2, gravity: 0, drag: 0,
        r: 1, g: 1, b: 1,
      });
    }
    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    this.geometry.setAttribute('aColor', new THREE.BufferAttribute(this.colors, 3));
    this.geometry.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    this.geometry.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphas, 1));
    this.material = new THREE.ShaderMaterial({
      uniforms: { uScale: { value: 700 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.NormalBlending,
    });
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 8;
    this.group.add(this.points);

    for (let i = 0; i < 12; i++) {
      const material = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(new THREE.RingGeometry(0.84, 1.0, 56), material);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      mesh.renderOrder = 7;
      this.group.add(mesh);
      this.rings.push({ mesh, material, active: false, t: 0, dur: 1, fromR: 1, toR: 2, baseOpacity: 0.8, y: 0.3 });
    }
  }

  setPointScale(scale: number): void {
    this.material.uniforms.uScale.value = scale;
  }

  private nextParticle(): Particle {
    for (let k = 0; k < MAX_PARTICLES; k++) {
      const idx = (this.cursor + k) % MAX_PARTICLES;
      if (!this.pool[idx].active) {
        this.cursor = (idx + 1) % MAX_PARTICLES;
        return this.pool[idx];
      }
    }
    const idx = this.cursor;
    this.cursor = (this.cursor + 1) % MAX_PARTICLES;
    return this.pool[idx];
  }

  emit(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    color: string | THREE.Color,
    size: number,
    life: number,
    gravity = 11,
    drag = 0.6,
  ): void {
    const p = this.nextParticle();
    const c = color instanceof THREE.Color ? color : new THREE.Color(color);
    if (!p.active) this.liveParticles += 1;
    p.active = true;
    this.emitPending = true;
    p.x = x; p.y = y; p.z = z;
    p.vx = vx; p.vy = vy; p.vz = vz;
    p.life = life; p.maxLife = life;
    p.size = size;
    p.gravity = gravity;
    p.drag = drag;
    p.r = c.r; p.g = c.g; p.b = c.b;
  }

  /** Colourful burst used when something is swallowed, a pickup is grabbed, etc. */
  burst(
    x: number,
    y: number,
    z: number,
    colors: string[],
    count: number,
    opts: { speed?: number; up?: number; size?: number; life?: number; gravity?: number; radius?: number } = {},
  ): void {
    const speed = opts.speed ?? 4.2;
    const up = opts.up ?? 3.6;
    const size = opts.size ?? 0.26;
    const life = opts.life ?? 0.65;
    const gravity = opts.gravity ?? 11;
    const radius = opts.radius ?? 0.25;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = speed * (0.35 + Math.random() * 0.8);
      const col = colors[i % colors.length];
      this.emit(
        x + Math.cos(a) * radius * Math.random(),
        y + 0.15 + Math.random() * 0.5,
        z + Math.sin(a) * radius * Math.random(),
        Math.cos(a) * sp,
        up * (0.45 + Math.random() * 0.9),
        Math.sin(a) * sp,
        col,
        size * (0.65 + Math.random() * 0.75),
        life * (0.7 + Math.random() * 0.5),
        gravity,
        0.8,
      );
    }
  }

  ring(
    x: number,
    y: number,
    z: number,
    color: string | THREE.Color,
    fromR: number,
    toR: number,
    dur = 0.55,
    opacity = 0.85,
    thicknessNote = 0,
  ): void {
    void thicknessNote;
    const r = this.rings[this.ringCursor];
    this.ringCursor = (this.ringCursor + 1) % this.rings.length;
    r.active = true;
    r.t = 0;
    r.dur = dur;
    r.fromR = fromR;
    r.toR = toR;
    r.baseOpacity = opacity;
    r.y = y;
    r.material.color.set(color);
    r.mesh.position.set(x, y, z);
    r.mesh.scale.setScalar(fromR);
    r.mesh.visible = true;
    r.material.opacity = opacity;
  }

  update(dt: number): void {
    // particles: only touch the GPU buffers while active particles are running,
    // or when a frozen frame still has a new emit to show.
    let upload = false;
    if (this.liveParticles > 0 && (dt > 0 || this.emitPending)) {
      for (let i = 0; i < MAX_PARTICLES; i++) {
        const p = this.pool[i];
        if (!p.active) continue;
        p.life -= dt;
        if (p.life <= 0) {
          p.active = false;
          this.liveParticles -= 1;
          this.sizes[i] = 0;
          this.alphas[i] = 0;
          continue;
        }
        p.vy -= p.gravity * dt;
        const drag = Math.max(0, 1 - p.drag * dt);
        p.vx *= drag;
        p.vz *= drag;
        p.x += p.vx * dt;
        p.y = Math.max(0.08, p.y + p.vy * dt);
        p.z += p.vz * dt;
        if (p.y <= 0.09 && p.vy < 0) {
          p.vy *= -0.32;
          p.vx *= 0.7;
          p.vz *= 0.7;
        }
        const t = p.life / p.maxLife;
        this.positions[i * 3] = p.x;
        this.positions[i * 3 + 1] = p.y;
        this.positions[i * 3 + 2] = p.z;
        this.colors[i * 3] = p.r;
        this.colors[i * 3 + 1] = p.g;
        this.colors[i * 3 + 2] = p.b;
        this.sizes[i] = p.size * (0.55 + 0.45 * t);
        this.alphas[i] = Math.min(1, t * 2.2);
      }
      this.emitPending = false;
      upload = true;
    }
    if (upload) {
      this.geometry.attributes.position.needsUpdate = true;
      this.geometry.attributes.aColor.needsUpdate = true;
      this.geometry.attributes.aSize.needsUpdate = true;
      this.geometry.attributes.aAlpha.needsUpdate = true;
    }

    // rings
    for (const r of this.rings) {
      if (!r.active) continue;
      r.t += dt;
      const k = Math.min(1, r.t / r.dur);
      const e = 1 - Math.pow(1 - k, 3);
      const rad = r.fromR + (r.toR - r.fromR) * e;
      r.mesh.scale.setScalar(rad);
      r.material.opacity = r.baseOpacity * (1 - k) * (1 - k);
      if (k >= 1) {
        r.active = false;
        r.mesh.visible = false;
      }
    }
  }

  clear(): void {
    if (this.liveParticles > 0) {
      this.sizes.fill(0);
      this.alphas.fill(0);
      this.geometry.attributes.position.needsUpdate = true;
      this.geometry.attributes.aColor.needsUpdate = true;
      this.geometry.attributes.aSize.needsUpdate = true;
      this.geometry.attributes.aAlpha.needsUpdate = true;
    }
    for (const p of this.pool) p.active = false;
    this.liveParticles = 0;
    this.emitPending = false;
    for (const r of this.rings) {
      r.active = false;
      r.mesh.visible = false;
    }
  }
}
