import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { CameraMode, IDeerSnapshot, ITerrainQuery } from '../core/types';

export interface ICinematicDirector {
  update(dt: number, camera: THREE.PerspectiveCamera, deer: readonly IDeerSnapshot[]): void;
  getShotInfo(): { index: number; title: string; subtitle: string; time: number; duration: number; fade: number };
  jumpToShot(index: number): void;
  seek(time: number): void;
  setPaused(paused: boolean): void;
  isPaused(): boolean;
}

export class CameraController {
  public readonly camera: THREE.PerspectiveCamera;
  public readonly orbit: OrbitControls;

  private mode: CameraMode = 'free';
  private baseFov = 48;
  private director: ICinematicDirector | null = null;
  private followIndex = 0;
  private readonly followPos = new THREE.Vector3();
  private readonly followLook = new THREE.Vector3();
  private readonly tmpDesiredPos = new THREE.Vector3();
  private readonly terrain: ITerrainQuery;

  constructor(canvas: HTMLElement, terrain: ITerrainQuery) {
    this.terrain = terrain;
    this.camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.2, 500);
    this.camera.position.set(-34, 14, 42);

    this.orbit = new OrbitControls(this.camera, canvas);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.06;
    this.orbit.maxPolarAngle = Math.PI * 0.485;
    this.orbit.minDistance = 2.0;
    this.orbit.maxDistance = 160;
    this.orbit.target.set(0, 1.5, 4);
    this.orbit.update();
  }

  public setCinematicDirector(director: ICinematicDirector): void {
    this.director = director;
  }

  public setBaseFov(fov: number): void {
    this.baseFov = fov;
    if (this.mode !== 'cinematic' && Math.abs(this.camera.fov - fov) > 0.02) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }

  public setMode(mode: CameraMode): void {
    if (mode === 'cinematic' && !this.director) {
      this.mode = 'free';
      return;
    }
    this.mode = mode;
    this.orbit.enabled = mode === 'free';
    if (mode === 'cinematic') {
      document.body.classList.add('cinematic-mode');
    } else {
      document.body.classList.remove('cinematic-mode');
      if (Math.abs(this.camera.fov - this.baseFov) > 0.02) {
        this.camera.fov = this.baseFov;
        this.camera.updateProjectionMatrix();
      }
    }
  }

  public getMode(): CameraMode {
    return this.mode;
  }

  public setPose(pos: [number, number, number], target: [number, number, number]): void {
    this.setMode('free');
    this.camera.position.set(pos[0], pos[1], pos[2]);
    this.orbit.target.set(target[0], target[1], target[2]);
    this.camera.fov = this.baseFov;
    this.camera.updateProjectionMatrix();
    this.orbit.update();
  }

  public cycleFollowDeer(count: number): void {
    if (count > 0) {
      this.followIndex = (this.followIndex + 1) % count;
    }
  }

  public resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(height, 1);
    this.camera.updateProjectionMatrix();
  }

  public update(dt: number, deer: readonly IDeerSnapshot[]): void {
    if (this.mode === 'cinematic' && this.director) {
      this.director.update(dt, this.camera, deer);
      return;
    }

    if (this.mode === 'follow' && deer.length > 0) {
      const targetDeer = deer[this.followIndex % deer.length];
      const backX = -targetDeer.forward.x * 5.2 + targetDeer.forward.z * 2.2;
      const backZ = -targetDeer.forward.z * 5.2 - targetDeer.forward.x * 2.2;
      const desiredX = targetDeer.position.x + backX;
      const desiredZ = targetDeer.position.z + backZ;
      const desiredY = Math.max(
        this.terrain.getHeightAt(desiredX, desiredZ) + 0.9,
        targetDeer.position.y + 2.1,
      );

      const alpha = 1 - Math.exp(-dt * 4.2);
      if (this.followPos.lengthSq() < 0.001) {
        this.followPos.set(desiredX, desiredY, desiredZ);
        this.followLook.copy(targetDeer.headWorldPos);
      } else {
        this.tmpDesiredPos.set(desiredX, desiredY, desiredZ);
        this.followPos.lerp(this.tmpDesiredPos, alpha);
        this.followLook.lerp(targetDeer.headWorldPos, 1 - Math.exp(-dt * 6.0));
      }
      this.camera.position.copy(this.followPos);
      this.camera.lookAt(this.followLook);
      return;
    }

    // Free orbit mode — keep camera above terrain
    this.orbit.update();
    const minY = this.terrain.getHeightAt(this.camera.position.x, this.camera.position.z) + 0.5;
    if (this.camera.position.y < minY) {
      this.camera.position.y = minY;
    }
  }
}
