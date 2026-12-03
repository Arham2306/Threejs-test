import * as THREE from 'three';
import type { ICinematicDirector } from './CameraController';
import type { ICollisionWorld, IDeerSnapshot, IRiverQuery, ITerrainQuery } from '../core/types';
import type { HeroLogInfo } from '../world/PropsSystem';

interface ShotDefinition {
  title: string;
  subtitle: string;
  startSec: number;
  endSec: number;
  fovStart: number;
  fovEnd: number;
  evaluate: (
    u: number,
    elapsed: number,
    deer: readonly IDeerSnapshot[],
    outPos: THREE.Vector3,
    outLook: THREE.Vector3,
  ) => void;
}

export class CinematicCameraSystem implements ICinematicDirector {
  public readonly totalDuration = 78;

  private readonly terrain: ITerrainQuery;
  private readonly river: IRiverQuery;
  private readonly collision: ICollisionWorld;
  private readonly heroLog: HeroLogInfo;
  private readonly shots: ShotDefinition[];

  private time = 0;
  private paused = false;
  private activeShotIdx = -1;
  private lockedDeerId: string | null = null;
  private fadeAlpha = 0;
  private fovBonus = 0;

  private readonly dampedPos = new THREE.Vector3();
  private readonly dampedLook = new THREE.Vector3();
  private readonly desiredPos = new THREE.Vector3();
  private readonly desiredLook = new THREE.Vector3();
  private readonly tmpPos2 = new THREE.Vector2();
  private readonly anchorPos = new THREE.Vector3();
  private readonly anchorForward = new THREE.Vector3(0, 0, 1);

  constructor(
    terrain: ITerrainQuery,
    river: IRiverQuery,
    collision: ICollisionWorld,
    heroLog: HeroLogInfo,
  ) {
    this.terrain = terrain;
    this.river = river;
    this.collision = collision;
    this.heroLog = heroLog;
    this.shots = this.buildShots();
    this.onEnterShot(0, []);
  }

  private buildShots(): ShotDefinition[] {
    // Shot 1: Dawn Over the Valley (0-10s) - clear above birch canopy
    const valleyPosCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-36, 18.5, 36),
      new THREE.Vector3(-18, 14.5, 22),
      new THREE.Vector3(4, 10.8, 8),
      new THREE.Vector3(28, 13.5, -10),
    ]);
    const valleyLookCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-8, 2.5, 8),
      new THREE.Vector3(6, 2.0, 2),
      new THREE.Vector3(22, 2.5, -8),
      new THREE.Vector3(44, 3.5, -14),
    ]);

    // Shot 3: Sunlit Woodland Canopy (20-30s)
    const canopyPosCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(28, 2.6, 36),
      new THREE.Vector3(18, 3.0, 29),
      new THREE.Vector3(10, 3.4, 23),
    ]);
    const canopyLookCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(8, 5.2, 16),
      new THREE.Vector3(0, 5.8, 12),
      new THREE.Vector3(-8, 6.4, 8),
    ]);

    // Shot 8: Golden Hour Valley Crane Pull-back (70-78s) - open river/meadow corridor
    const finalePosCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(2, 4.8, 18),
      new THREE.Vector3(-12, 11.5, 24),
      new THREE.Vector3(-34, 18.5, 34),
    ]);
    const finaleLookCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 1.5, 6),
      new THREE.Vector3(-4, 2.5, 4),
      new THREE.Vector3(-8, 3.0, 4),
    ]);

    return [
      {
        title: 'Dawn Over the Valley',
        subtitle: 'Golden mist drifting above the forested river valley',
        startSec: 0,
        endSec: 10,
        fovStart: 48,
        fovEnd: 46,
        evaluate: (u, _t, _deer, outPos, outLook) => {
          valleyPosCurve.getPointAt(u, outPos);
          valleyLookCurve.getPointAt(u, outLook);
        },
      },
      {
        title: 'The Winding Current',
        subtitle: 'Skimming low above the flowing forest river',
        startSec: 10,
        endSec: 20,
        fovStart: 46,
        fovEnd: 48,
        evaluate: (u, _t, _deer, outPos, outLook) => {
          const riverU = THREE.MathUtils.lerp(0.24, 0.50, u);
          const lookU = Math.min(0.95, riverU + 0.09);
          const cur = this.river.sampleCurveAt(riverU);
          const ahead = this.river.sampleCurveAt(lookU);
          const lateral = Math.sin(u * Math.PI) * 1.4;
          outPos.set(
            cur.point.x - cur.tangent.z * lateral,
            this.river.getWaterLevel() + 1.85 + Math.sin(u * Math.PI) * 0.45,
            cur.point.z + cur.tangent.x * lateral,
          );
          outLook.set(ahead.point.x, this.river.getWaterLevel() + 0.55, ahead.point.z);
        },
      },
      {
        title: 'Sunlit Woodland Canopy',
        subtitle: 'Through ancient oaks, white birches, and towering pines',
        startSec: 20,
        endSec: 30,
        fovStart: 45,
        fovEnd: 42,
        evaluate: (u, _t, _deer, outPos, outLook) => {
          canopyPosCurve.getPointAt(u, outPos);
          canopyLookCurve.getPointAt(u, outLook);
        },
      },
      {
        title: 'Meadow Grazers',
        subtitle: 'Telephoto tracking through sunlit meadow grass',
        startSec: 30,
        endSec: 41,
        fovStart: 38,
        fovEnd: 40,
        evaluate: (u, _t, deer, outPos, outLook) => {
          const target = this.pickLockedOrBestDeer(deer, (d) =>
            d.state === 'graze' || d.state === 'walk' ? 0 : 10,
          );
          if (target) {
            this.anchorPos.lerp(target.position, 0.08);
            outLook.copy(target.headWorldPos).lerp(
              new THREE.Vector3(target.position.x, target.position.y + 0.85, target.position.z),
              0.45,
            );
          } else {
            outLook.set(0, this.terrain.getHeightAt(0, 30) + 0.9, 30);
          }
          const angle = THREE.MathUtils.lerp(0.55, 1.65, u);
          const dist = 5.4;
          const cx = this.anchorPos.x + Math.sin(angle) * dist;
          const cz = this.anchorPos.z + Math.cos(angle) * dist;
          const cy = Math.max(this.terrain.getHeightAt(cx, cz) + 1.15, this.anchorPos.y + 1.25);
          outPos.set(cx, cy, cz);
        },
      },
      {
        title: "Water's Edge",
        subtitle: 'Quiet moment along the shimmering riverbank',
        startSec: 41,
        endSec: 52,
        fovStart: 40,
        fovEnd: 38,
        evaluate: (u, _t, deer, outPos, outLook) => {
          const drinkSpot = this.river.getDrinkingSpots()[3] ?? this.river.getDrinkingSpots()[0];
          const nearDrink = this.pickLockedOrBestDeer(deer, (d) => {
            if (d.state === 'drink') return -100;
            const dist = Math.hypot(d.position.x - drinkSpot.standPos.x, d.position.z - drinkSpot.standPos.z);
            return dist < 12 ? dist : 9999;
          });
          const drinker =
            nearDrink &&
            (nearDrink.state === 'drink' ||
              Math.hypot(nearDrink.position.x - drinkSpot.standPos.x, nearDrink.position.z - drinkSpot.standPos.z) < 12)
              ? nearDrink
              : null;

          const focusX = drinker ? drinker.position.x : drinkSpot.standPos.x;
          const focusY = drinker ? drinker.position.y + 0.65 : drinkSpot.standPos.y + 0.55;
          const focusZ = drinker ? drinker.position.z : drinkSpot.standPos.z;
          const dirX = drinker ? drinker.forward.x : drinkSpot.faceDir.x;
          const dirZ = drinker ? drinker.forward.z : drinkSpot.faceDir.z;

          // Position across the shallow water edge looking back toward the deer & birch bank
          const sideX = -dirZ;
          const sideZ = dirX;
          const sweep = THREE.MathUtils.lerp(-2.2, 2.4, u);
          const cx = focusX + dirX * 4.2 + sideX * sweep;
          const cz = focusZ + dirZ * 4.2 + sideZ * sweep;
          const cy = Math.max(this.terrain.getHeightAt(cx, cz) + 0.9, this.river.getWaterLevel() + 1.25);
          outPos.set(cx, cy, cz);
          outLook.set(focusX, focusY, focusZ);
        },
      },
      {
        title: 'Through the Birch Grove',
        subtitle: 'Following the herd beneath pale birch canopies',
        startSec: 52,
        endSec: 62,
        fovStart: 42,
        fovEnd: 44,
        evaluate: (u, _t, deer, outPos, outLook) => {
          const stag = this.pickLockedOrBestDeer(deer, (d) =>
            (d.species === 'stag' ? -15 : 0) - d.speed * 4,
          );
          if (stag) {
            this.anchorPos.lerp(stag.position, 0.12);
            this.anchorForward.lerp(stag.forward, 0.08).normalize();
            outLook.set(stag.position.x, stag.position.y + 0.95, stag.position.z);
          } else {
            outLook.set(8, this.terrain.getHeightAt(8, 24) + 1.0, 24);
          }
          const sideX = -this.anchorForward.z;
          const sideZ = this.anchorForward.x;
          const lead = THREE.MathUtils.lerp(-3.2, 2.2, u);
          const cx = this.anchorPos.x + sideX * 4.8 + this.anchorForward.x * lead;
          const cz = this.anchorPos.z + sideZ * 4.8 + this.anchorForward.z * lead;
          const cy = Math.max(this.terrain.getHeightAt(cx, cz) + 1.25, this.anchorPos.y + 1.45);
          outPos.set(cx, cy, cz);
        },
      },
      {
        title: 'Forest Floor',
        subtitle: 'Mossy fallen timber, wild ferns, and dappled gold',
        startSec: 62,
        endSec: 70,
        fovStart: 42,
        fovEnd: 40,
        evaluate: (u, _t, _deer, outPos, outLook) => {
          const log = this.heroLog;
          const sideX = -Math.sin(log.yaw);
          const sideZ = Math.cos(log.yaw);
          const alongX = Math.cos(log.yaw);
          const alongZ = Math.sin(log.yaw);
          const pan = THREE.MathUtils.lerp(-2.6, 2.6, u);
          const cx = log.position.x + sideX * 4.2 + alongX * pan;
          const cz = log.position.z + sideZ * 4.2 + alongZ * pan;
          const cy = Math.max(this.terrain.getHeightAt(cx, cz) + 0.95, log.position.y + 1.15);
          outPos.set(cx, cy, cz);
          outLook.set(log.position.x + alongX * (pan * 0.25), log.position.y + 0.35, log.position.z + alongZ * (pan * 0.25));
        },
      },
      {
        title: 'Golden Hour Valley',
        subtitle: 'Rising above the tranquil riverbend at dusk',
        startSec: 70,
        endSec: 78,
        fovStart: 46,
        fovEnd: 50,
        evaluate: (u, _t, _deer, outPos, outLook) => {
          finalePosCurve.getPointAt(u, outPos);
          finaleLookCurve.getPointAt(u, outLook);
        },
      },
    ];
  }

  private pickLockedOrBestDeer(
    deer: readonly IDeerSnapshot[],
    scoreFn: (d: IDeerSnapshot) => number,
  ): IDeerSnapshot | null {
    if (deer.length === 0) return null;
    if (this.lockedDeerId) {
      const existing = deer.find((d) => d.id === this.lockedDeerId);
      if (existing) return existing;
    }
    let best: IDeerSnapshot = deer[0];
    let bestScore = scoreFn(best);
    for (let i = 1; i < deer.length; i++) {
      const s = scoreFn(deer[i]);
      if (s < bestScore) {
        bestScore = s;
        best = deer[i];
      }
    }
    this.lockedDeerId = best.id;
    return best;
  }

  private onEnterShot(idx: number, deer: readonly IDeerSnapshot[]): void {
    this.activeShotIdx = idx;
    this.lockedDeerId = null;

    if (deer.length > 0) {
      const first = this.pickLockedOrBestDeer(deer, (d) =>
        idx === 3 && d.state === 'graze'
          ? -10
          : idx === 4 && d.state === 'drink'
            ? -100
            : idx === 5 && d.species === 'stag'
              ? -20
              : 0,
      );
      if (first) {
        this.anchorPos.copy(first.position);
        this.anchorForward.copy(first.forward);
      }
    } else {
      this.anchorPos.set(0, this.terrain.getHeightAt(0, 28), 28);
    }

    // Snap damped camera state cleanly at cut boundaries
    const shot = this.shots[idx];
    const localU = THREE.MathUtils.clamp(
      (this.time - shot.startSec) / Math.max(shot.endSec - shot.startSec, 0.01),
      0,
      1,
    );
    shot.evaluate(localU, this.time, deer, this.desiredPos, this.desiredLook);
    this.enforceClearance(this.desiredPos);
    this.dampedPos.copy(this.desiredPos);
    this.dampedLook.copy(this.desiredLook);
  }

  private enforceClearance(pos: THREE.Vector3): void {
    // Keep camera safely clear of tree trunks, boulders, and ground/water surface
    this.tmpPos2.set(pos.x, pos.z);
    this.collision.resolveCircle(this.tmpPos2, 1.05);
    pos.x = this.tmpPos2.x;
    pos.z = this.tmpPos2.y;

    const minGroundY = this.terrain.getHeightAt(pos.x, pos.z) + 0.72;
    const minWaterY = this.river.getWaterLevel() + 0.85;
    pos.y = Math.max(pos.y, minGroundY, minWaterY);
  }

  public getShotList(): Array<{ title: string }> {
    return this.shots.map((s) => ({ title: s.title }));
  }

  public getShotInfo() {
    const idx = Math.max(0, this.activeShotIdx);
    const shot = this.shots[idx];
    return {
      index: idx,
      title: shot.title,
      subtitle: shot.subtitle,
      time: this.time,
      duration: this.totalDuration,
      fade: this.fadeAlpha,
    };
  }

  public jumpToShot(index: number): void {
    const clamped = THREE.MathUtils.clamp(index, 0, this.shots.length - 1);
    this.time = this.shots[clamped].startSec + 0.5;
    this.activeShotIdx = -1; // forces crisp snap on next update
    this.fadeAlpha = 0;
  }

  public seek(timeSec: number): void {
    this.time = ((timeSec % this.totalDuration) + this.totalDuration) % this.totalDuration;
    this.activeShotIdx = -1;
    this.fadeAlpha = 0;
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public setFovBonus(bonus: number): void {
    this.fovBonus = bonus;
  }

  public update(dt: number, camera: THREE.PerspectiveCamera, deer: readonly IDeerSnapshot[]): void {
    if (!this.paused) {
      this.time = (this.time + dt) % this.totalDuration;
    }

    let idx = this.shots.findIndex((s) => this.time >= s.startSec && this.time < s.endSec);
    if (idx < 0) idx = this.shots.length - 1;

    if (idx !== this.activeShotIdx) {
      this.onEnterShot(idx, deer);
    }

    const shot = this.shots[idx];
    const dur = Math.max(shot.endSec - shot.startSec, 0.01);
    const u = THREE.MathUtils.clamp((this.time - shot.startSec) / dur, 0, 1);

    shot.evaluate(u, this.time, deer, this.desiredPos, this.desiredLook);
    this.enforceClearance(this.desiredPos);

    // Critically-damped smooth tracking + subtle organic camera breathing
    const posAlpha = 1 - Math.exp(-dt * 4.5);
    const lookAlpha = 1 - Math.exp(-dt * 5.5);
    this.dampedPos.lerp(this.desiredPos, posAlpha);
    this.dampedLook.lerp(this.desiredLook, lookAlpha);

    const breatheY = Math.sin(this.time * 1.15) * 0.035;
    const breatheX = Math.cos(this.time * 0.85) * 0.025;
    camera.position.set(this.dampedPos.x + breatheX, this.dampedPos.y + breatheY, this.dampedPos.z);
    camera.lookAt(this.dampedLook);

    const nextFov = THREE.MathUtils.lerp(shot.fovStart, shot.fovEnd, u) + this.fovBonus;
    if (Math.abs(camera.fov - nextFov) > 0.02) {
      camera.fov = nextFov;
      camera.updateProjectionMatrix();
    }

    // Smooth 0.4s cross-dissolve at cut boundaries
    const timeInShot = this.time - shot.startSec;
    const timeLeft = shot.endSec - this.time;
    const fadeIn = timeInShot < 0.4 ? 1 - timeInShot / 0.4 : 0;
    const fadeOut = timeLeft < 0.4 ? 1 - timeLeft / 0.4 : 0;
    this.fadeAlpha = Math.max(fadeIn, fadeOut) * 0.85;
  }
}
