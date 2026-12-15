import * as THREE from 'three';
import type { PickupDef, PickupType } from '../sim/types';
import { pickupTexture } from './textures';

export const PICKUP_COLORS: Record<PickupType, string> = {
  magnet: '#ff4f8b',
  boost: '#ffb41f',
  double: '#27c9e8',
};

export class PickupView {
  readonly def: PickupDef;
  readonly group = new THREE.Group();
  readonly token = new THREE.Group();
  private readonly pad: THREE.Mesh;
  private readonly halo: THREE.Mesh;
  private readonly glow: THREE.Mesh;

  constructor(def: PickupDef) {
    this.def = def;
    this.group.name = `pickup:${def.id}`;
    this.group.position.set(def.x, def.baseY, def.z);

    const color = PICKUP_COLORS[def.type];

    const faceTex = pickupTexture(def.type);
    const sideMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      roughness: 0.35,
      metalness: 0.25,
      emissive: new THREE.Color(color),
      emissiveIntensity: 0.22,
    });
    const faceMat = new THREE.MeshBasicMaterial({ map: faceTex, toneMapped: false });
    const radius = 0.64;
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(radius, radius, 0.18, 40, 1, false),
      [sideMat, faceMat, faceMat],
    );
    body.rotation.x = Math.PI / 2;
    body.castShadow = true;
    this.token.add(body);

    // Glossy rim around the coin.
    const rim = new THREE.Mesh(
      new THREE.TorusGeometry(radius + 0.018, 0.055, 10, 44),
      new THREE.MeshStandardMaterial({
        color: 0xfff7dc,
        roughness: 0.3,
        metalness: 0.1,
        emissive: 0xfff0b8,
        emissiveIntensity: 0.2,
      }),
    );
    rim.position.z = 0.01;
    this.token.add(rim);

    this.token.position.y = 1.2;
    this.group.add(this.token);

    // Soft pulse halo in the token's plane.
    this.halo = new THREE.Mesh(
      new THREE.TorusGeometry(radius + 0.24, 0.025, 8, 44),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity: 0.7, toneMapped: false }),
    );
    this.halo.position.y = 1.2;
    this.group.add(this.halo);

    // Ground pad ring + translucent glow disc.
    this.pad = new THREE.Mesh(
      new THREE.TorusGeometry(0.82, 0.045, 8, 44),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color), toneMapped: false }),
    );
    this.pad.rotation.x = Math.PI / 2;
    this.pad.position.y = 0.055;
    this.group.add(this.pad);

    this.glow = new THREE.Mesh(
      new THREE.CircleGeometry(0.82, 36),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(color),
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    );
    this.glow.rotation.x = -Math.PI / 2;
    this.glow.position.y = 0.045;
    this.group.add(this.glow);
  }

  sync(active: boolean, ambientTime: number): void {
    this.group.visible = active;
    if (!active) return;
    const bob = Math.sin(ambientTime * 2.5 + this.def.x * 0.4 + this.def.z * 0.2) * 0.14;
    this.token.position.y = 1.22 + bob;
    this.token.rotation.y = ambientTime * 1.65 + this.def.x;
    this.halo.rotation.x = ambientTime * 0.9;
    this.halo.rotation.y = ambientTime * 0.55;
    this.halo.position.y = 1.22 + bob;
    const pulse = 0.92 + Math.sin(ambientTime * 3.1) * 0.08;
    this.halo.scale.setScalar(pulse);
    (this.glow.material as THREE.MeshBasicMaterial).opacity = 0.18 + 0.09 * (0.5 + 0.5 * Math.sin(ambientTime * 3.1));
  }
}
