import * as THREE from 'three';
import type { DeerActionState, DeerSpecies, IDeerSnapshot, ITerrainQuery } from '../core/types';
import { DeerAnimator } from './DeerAnimator';
import type { DeerInstanceRig } from './DeerAssetInspector';

let sharedShadowMat: THREE.MeshBasicMaterial | null = null;

function getContactShadowMaterial(): THREE.MeshBasicMaterial {
  if (sharedShadowMat) return sharedShadowMat;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size * 0.5, size * 0.5, 4, size * 0.5, size * 0.5, size * 0.48);
  grad.addColorStop(0.0, 'rgba(10, 12, 8, 0.85)');
  grad.addColorStop(0.45, 'rgba(12, 14, 10, 0.46)');
  grad.addColorStop(1.0, 'rgba(12, 14, 10, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  sharedShadowMat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  return sharedShadowMat;
}

export class DeerEntity {
  public readonly id: string;
  public readonly species: DeerSpecies;
  public readonly rig: DeerInstanceRig;
  public readonly animator: DeerAnimator;

  public readonly position = new THREE.Vector3();
  public readonly velocity = new THREE.Vector3();
  public readonly forward = new THREE.Vector3(0, 0, 1);
  public readonly headWorldPos = new THREE.Vector3();

  public yaw = 0;
  public speed = 0;

  private readonly terrain: ITerrainQuery;
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly smoothedNormal = new THREE.Vector3(0, 1, 0);
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpAlignQuat = new THREE.Quaternion();
  private readonly tmpYawQuat = new THREE.Quaternion();

  private readonly snapshot: IDeerSnapshot;

  constructor(
    id: string,
    species: DeerSpecies,
    rig: DeerInstanceRig,
    terrain: ITerrainQuery,
    x: number,
    z: number,
    yaw: number,
    initialState: DeerActionState,
    phaseSeed: number,
  ) {
    this.id = id;
    this.species = species;
    this.rig = rig;
    this.terrain = terrain;
    this.yaw = yaw;

    const y = terrain.getHeightAt(x, z);
    this.position.set(x, y, z);
    this.forward.set(Math.sin(yaw), 0, Math.cos(yaw)).normalize();
    this.terrain.getNormalAt(x, z, this.smoothedNormal);
    this.clampNormal(this.smoothedNormal);

    this.animator = new DeerAnimator(rig, initialState, phaseSeed);

    const shadowW = species === 'stag' ? 1.05 : 0.88;
    const shadowL = species === 'stag' ? 1.75 : 1.48;
    const shadowGeo = new THREE.PlaneGeometry(shadowW, shadowL);
    shadowGeo.rotateX(-Math.PI / 2);
    const contactShadow = new THREE.Mesh(shadowGeo, getContactShadowMaterial());
    contactShadow.position.y = 0.032;
    contactShadow.renderOrder = -1;
    rig.root.add(contactShadow);

    this.snapshot = {
      id: this.id,
      species: this.species,
      position: this.position,
      forward: this.forward,
      velocity: this.velocity,
      speed: this.speed,
      state: this.animator.getState(),
      headWorldPos: this.headWorldPos,
    };
    this.syncTransform(1.0);
  }

  private clampNormal(n: THREE.Vector3, maxTiltBlend = 0.45): void {
    // Limit pitch/roll tilt on very steep terrain so deer posture stays natural
    if (n.y < 0.88) {
      n.lerp(this.up, maxTiltBlend).normalize();
    }
  }

  public setMotion(
    desiredState: DeerActionState,
    moveDirX: number,
    moveDirZ: number,
    targetSpeed: number,
    dt: number,
    turnRate = 3.2,
  ): void {
    const dirLen = Math.hypot(moveDirX, moveDirZ);
    if (dirLen > 1e-4) {
      const targetYaw = Math.atan2(moveDirX, moveDirZ);
      let delta = targetYaw - this.yaw;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      this.yaw += THREE.MathUtils.clamp(delta, -turnRate * dt, turnRate * dt);
    }

    this.forward.set(Math.sin(this.yaw), 0, Math.cos(this.yaw)).normalize();

    // Smooth acceleration/deceleration
    const accelRate = targetSpeed > this.speed ? 3.5 : 5.2;
    this.speed = THREE.MathUtils.lerp(this.speed, targetSpeed, 1 - Math.exp(-dt * accelRate));
    if (this.speed < 0.03 && targetSpeed < 0.03) {
      this.speed = 0;
    }

    this.velocity.set(this.forward.x * this.speed, 0, this.forward.z * this.speed);
    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;

    // Enforce stride-matched locomotion state transitions (Rule 5 & 6)
    let animState: DeerActionState = desiredState;
    if (this.speed >= 2.6) {
      animState = 'gallop';
    } else if (this.speed >= 0.14) {
      animState = 'walk';
    } else if (desiredState === 'walk' || desiredState === 'gallop') {
      animState = 'idle';
    }

    const fade = animState === 'gallop' || this.animator.getState() === 'gallop' ? 0.26 : 0.40;
    this.animator.setState(animState, fade);
  }

  public update(dt: number): void {
    this.syncTransform(dt);
    this.animator.update(dt, this.speed);
    this.rig.root.updateMatrixWorld(true);

    if (this.rig.bones.head) {
      this.rig.bones.head.getWorldPosition(this.headWorldPos);
    } else {
      this.headWorldPos.set(
        this.position.x + this.forward.x * 0.7,
        this.position.y + 1.15,
        this.position.z + this.forward.z * 0.7,
      );
    }

    const mutableSnap = this.snapshot as { speed: number; state: DeerActionState };
    mutableSnap.speed = this.speed;
    mutableSnap.state = this.animator.getState();
  }

  private syncTransform(dt: number): void {
    const isDrinking = this.animator.getState() === 'drink';
    const groundY = this.terrain.getHeightAt(this.position.x, this.position.z);
    this.position.y = groundY - (isDrinking ? 0.09 : 0.0);
    this.rig.root.position.copy(this.position);

    this.terrain.getNormalAt(this.position.x, this.position.z, this.tmpNormal);
    this.clampNormal(this.tmpNormal, isDrinking ? 0.68 : 0.45);
    const alpha = dt >= 1 ? 1 : 1 - Math.exp(-dt * 8.0);
    this.smoothedNormal.lerp(this.tmpNormal, alpha).normalize();

    this.tmpAlignQuat.setFromUnitVectors(this.up, this.smoothedNormal);
    this.tmpYawQuat.setFromAxisAngle(this.up, this.yaw);
    this.rig.root.quaternion.multiplyQuaternions(this.tmpAlignQuat, this.tmpYawQuat);
  }

  public getSnapshot(): IDeerSnapshot {
    return this.snapshot;
  }
}
