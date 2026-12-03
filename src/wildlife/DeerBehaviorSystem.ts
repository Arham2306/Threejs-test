import * as THREE from 'three';
import type { ICollisionWorld, IRiverQuery, ITerrainQuery, RiverDrinkSpot } from '../core/types';
import { createRng } from '../utils/noise';
import type { DeerEntity } from './DeerEntity';

export type DeerBrainState =
  | 'GRAZING'
  | 'WANDERING'
  | 'SEEKING_WATER'
  | 'DRINKING'
  | 'RESTING_IDLE'
  | 'ALERT'
  | 'FLEEING';

interface DeerBrain {
  entity: DeerEntity;
  state: DeerBrainState;
  stateTimer: number;
  hunger: number;
  thirst: number;
  targetXZ: THREE.Vector2;
  drinkSpot: RiverDrinkSpot | null;
  rippleTimer: number;
  lookSeed: number;
}

export class DeerBehaviorSystem {
  private readonly terrain: ITerrainQuery;
  private readonly river: IRiverQuery;
  private readonly collision: ICollisionWorld;
  private readonly rng = createRng(40961);
  private readonly brains: DeerBrain[] = [];

  private readonly tmpPos2 = new THREE.Vector2();
  private readonly tmpSteer = new THREE.Vector2();
  private readonly tmpGoal = new THREE.Vector2();
  private readonly tmpAvoid = new THREE.Vector2();
  private readonly tmpSep = new THREE.Vector2();
  private readonly tmpCoh = new THREE.Vector2();

  private startleCooldown = 14.0;

  constructor(terrain: ITerrainQuery, river: IRiverQuery, collision: ICollisionWorld) {
    this.terrain = terrain;
    this.river = river;
    this.collision = collision;
  }

  public registerDeer(
    entity: DeerEntity,
    initialState: DeerBrainState,
    initialTimer: number,
    drinkSpot: RiverDrinkSpot | null = null,
  ): void {
    const targetXZ = new THREE.Vector2(entity.position.x, entity.position.z);
    if (initialState === 'WANDERING') {
      this.pickWanderTarget(entity.position.x, entity.position.z, targetXZ);
    } else if (initialState === 'SEEKING_WATER' && drinkSpot) {
      targetXZ.set(drinkSpot.standPos.x, drinkSpot.standPos.z);
    }

    this.brains.push({
      entity,
      state: initialState,
      stateTimer: initialTimer,
      hunger: 0.3 + this.rng() * 0.5,
      thirst: initialState === 'DRINKING' || initialState === 'SEEKING_WATER' ? 0.9 : 0.2 + this.rng() * 0.55,
      targetXZ,
      drinkSpot,
      rippleTimer: 0.2,
      lookSeed: this.rng() * 100,
    });
  }

  private segmentCrossesRiver(x0: number, z0: number, x1: number, z1: number, minBankDist: number): boolean {
    for (let i = 1; i <= 7; i++) {
      const t = i / 8;
      const mx = x0 + (x1 - x0) * t;
      const mz = z0 + (z1 - z0) * t;
      if (this.terrain.getRiverDistanceAt(mx, mz) < minBankDist || this.terrain.getHeightAt(mx, mz) < 0.02) {
        return true;
      }
    }
    return false;
  }

  private pickWanderTarget(curX: number, curZ: number, out: THREE.Vector2): void {
    for (let attempt = 0; attempt < 20; attempt++) {
      const ang = this.rng() * Math.PI * 2;
      const dist = 8 + this.rng() * 18;
      // Bias gently toward central valley meadow around (2, 16)
      const tx = THREE.MathUtils.lerp(curX + Math.cos(ang) * dist, 2 + (this.rng() - 0.5) * 34, 0.28);
      const tz = THREE.MathUtils.lerp(curZ + Math.sin(ang) * dist, 16 + (this.rng() - 0.5) * 34, 0.28);

      if (Math.hypot(tx, tz) > 70) continue;
      if (this.terrain.getRiverDistanceAt(tx, tz) < 3.4) continue;
      if (this.terrain.getHeightAt(tx, tz) < 0.25) continue;
      if (this.terrain.getSlopeAt(tx, tz) > 0.36) continue;
      if (this.collision.isBlocked(tx, tz, 0.9)) continue;

      // Ensure straight path does not cross through the river channel
      if (this.segmentCrossesRiver(curX, curZ, tx, tz, 2.4)) continue;

      out.set(tx, tz);
      return;
    }
    out.set(curX, curZ);
  }

  private pickDrinkSpot(x: number, z: number): RiverDrinkSpot | null {
    const spots = this.river.getDrinkingSpots();
    if (spots.length === 0) return null;

    // Prefer nearby uncrowded drinking spots on a dry-ground reachable bank
    let best: RiverDrinkSpot | null = null;
    let bestScore = Infinity;
    for (const spot of spots) {
      if (this.segmentCrossesRiver(x, z, spot.standPos.x, spot.standPos.z, 0.75)) {
        continue;
      }
      const occupied = this.brains.some(
        (b) =>
          (b.state === 'DRINKING' || b.state === 'SEEKING_WATER') &&
          b.drinkSpot?.id === spot.id,
      );
      const d = Math.hypot(spot.standPos.x - x, spot.standPos.z - z) + (occupied ? 45 : 0);
      if (d < bestScore) {
        bestScore = d;
        best = spot;
      }
    }
    return best;
  }

  private pushToDryBank(b: DeerBrain): void {
    const e = b.entity;
    const c = this.river.getClosestPoint(e.position.x, e.position.z);
    let ax = e.position.x - c.point.x;
    let az = e.position.z - c.point.z;
    let len = Math.hypot(ax, az);
    if (len < 0.25 && b.drinkSpot) {
      ax = b.drinkSpot.standPos.x - c.point.x;
      az = b.drinkSpot.standPos.z - c.point.z;
      len = Math.hypot(ax, az);
    }
    if (len < 1e-4) {
      ax = -c.tangent.z;
      az = c.tangent.x;
      len = Math.hypot(ax, az) || 1;
    }
    const nx = ax / len;
    const nz = az / len;

    let tx = c.point.x + nx * (c.halfWidth + 5.0);
    let tz = c.point.z + nz * (c.halfWidth + 5.0);
    for (let d = c.halfWidth + 2.0; d <= c.halfWidth + 8.0; d += 0.3) {
      const cx = c.point.x + nx * d;
      const cz = c.point.z + nz * d;
      if (this.terrain.getHeightAt(cx, cz) >= 0.22 && this.terrain.getRiverDistanceAt(cx, cz) >= 2.8) {
        tx = cx;
        tz = cz;
        break;
      }
    }

    const ty = this.terrain.getHeightAt(tx, tz);
    e.position.set(tx, ty, tz);
    e.rig.root.position.copy(e.position);

    if (b.state === 'SEEKING_WATER' || b.state === 'DRINKING') {
      b.state = 'WANDERING';
      b.drinkSpot = null;
      b.stateTimer = 6 + this.rng() * 6;
    }
    this.pickWanderTarget(e.position.x, e.position.z, b.targetXZ);
  }

  private computeObstacleAvoidance(x: number, z: number, fwdX: number, fwdZ: number, out: THREE.Vector2): void {
    out.set(0, 0);
    const nearby = this.collision.queryNearby(x + fwdX * 1.4, z + fwdZ * 1.4, 5.5);
    const deerRadius = 0.65;

    for (let i = 0; i < nearby.length; i++) {
      const col = nearby[i];
      let cx = 0;
      let cz = 0;
      if (col.kind === 'circle') {
        cx = col.x;
        cz = col.z;
      } else {
        const abx = col.bx - col.ax;
        const abz = col.bz - col.az;
        const lenSq = abx * abx + abz * abz;
        const t = lenSq > 1e-5 ? THREE.MathUtils.clamp(((x - col.ax) * abx + (z - col.az) * abz) / lenSq, 0, 1) : 0;
        cx = col.ax + abx * t;
        cz = col.az + abz * t;
      }

      const dx = x - cx;
      const dz = z - cz;
      const dist = Math.hypot(dx, dz);
      const safeDist = col.radius + deerRadius + 1.85;
      if (dist < safeDist && dist > 1e-4) {
        const strength = Math.pow((safeDist - dist) / safeDist, 1.4);
        const nx = dx / dist;
        const nz = dz / dist;
        // Combine radial push + tangential sidestep so deer glide smoothly around trunks
        const sideSign = nx * -fwdZ + nz * fwdX >= 0 ? 1 : -1;
        out.x += (nx * 1.15 - fwdZ * sideSign * 0.85) * strength * 2.4;
        out.y += (nz * 1.15 + fwdX * sideSign * 0.85) * strength * 2.4;
      }
    }
  }

  private transitionState(brain: DeerBrain): void {
    const { entity } = brain;
    if (brain.state === 'DRINKING') {
      brain.thirst = 0.05;
      brain.drinkSpot = null;
      brain.state = 'WANDERING';
      brain.stateTimer = 8 + this.rng() * 7;
      this.pickWanderTarget(entity.position.x, entity.position.z, brain.targetXZ);
      return;
    }

    if (brain.state === 'FLEEING' || brain.state === 'ALERT') {
      brain.state = this.rng() < 0.55 ? 'GRAZING' : 'WANDERING';
      brain.stateTimer = 6 + this.rng() * 8;
      if (brain.state === 'WANDERING') {
        this.pickWanderTarget(entity.position.x, entity.position.z, brain.targetXZ);
      }
      return;
    }

    // Utility decision for next activity
    if (brain.thirst > 0.72) {
      const spot = this.pickDrinkSpot(entity.position.x, entity.position.z);
      if (spot) {
        brain.drinkSpot = spot;
        brain.targetXZ.set(spot.standPos.x, spot.standPos.z);
        brain.state = 'SEEKING_WATER';
        brain.stateTimer = 24;
        return;
      }
    }

    const r = this.rng();
    if (r < 0.44 || brain.hunger > 0.65) {
      brain.state = 'GRAZING';
      brain.stateTimer = 6 + this.rng() * 7;
      brain.hunger = Math.max(0.1, brain.hunger - 0.35);
    } else if (r < 0.82) {
      brain.state = 'WANDERING';
      brain.stateTimer = 7 + this.rng() * 9;
      this.pickWanderTarget(entity.position.x, entity.position.z, brain.targetXZ);
    } else {
      brain.state = 'RESTING_IDLE';
      brain.stateTimer = 4 + this.rng() * 4;
    }
  }

  public update(dt: number, elapsed: number): void {
    // Periodic natural herd startle event (brief gallop then calm)
    this.startleCooldown -= dt;
    if (this.startleCooldown <= 0) {
      this.startleCooldown = 22 + this.rng() * 14;
      const candidate = this.brains.find((b) => b.state === 'WANDERING' || b.state === 'GRAZING');
      if (candidate) {
        candidate.state = 'FLEEING';
        candidate.stateTimer = 3.2;
        this.pickWanderTarget(candidate.entity.position.x, candidate.entity.position.z, candidate.targetXZ);
      }
    }

    for (let i = 0; i < this.brains.length; i++) {
      const b = this.brains[i];
      const e = b.entity;
      b.hunger = Math.min(1, b.hunger + dt * 0.014);
      b.thirst = Math.min(1, b.thirst + dt * 0.016);
      b.stateTimer -= dt;

      if (b.state === 'DRINKING') {
        if (b.drinkSpot) {
          // Face cleanly toward the river
          e.setMotion('drink', b.drinkSpot.faceDir.x, b.drinkSpot.faceDir.z, 0, dt, 3.0);
        } else {
          e.setMotion('drink', 0, 0, 0, dt);
        }
        b.rippleTimer -= dt;
        if (b.rippleTimer <= 0) {
          b.rippleTimer = 0.85 + this.rng() * 0.45;
          const rx = b.drinkSpot ? b.drinkSpot.waterPos.x : e.headWorldPos.x;
          const rz = b.drinkSpot ? b.drinkSpot.waterPos.z : e.headWorldPos.z;
          this.river.emitRipple(rx, rz, 0.9);
        }
        if (b.stateTimer <= 0) this.transitionState(b);
        continue;
      }

      if (b.state === 'GRAZING' || b.state === 'RESTING_IDLE' || b.state === 'ALERT') {
        const anim = b.state === 'GRAZING' ? 'graze' : b.state === 'ALERT' ? 'idle_alert' : 'idle';
        e.setMotion(anim, 0, 0, 0, dt);
        if (this.terrain.getHeightAt(e.position.x, e.position.z) < 0.05) {
          this.pushToDryBank(b);
          continue;
        }
        e.animator.setTargetLookYaw(Math.sin(elapsed * 0.55 + b.lookSeed) * (b.state === 'ALERT' ? 0.42 : 0.18));
        if (b.stateTimer <= 0) this.transitionState(b);
        continue;
      }

      // Locomotion states: WANDERING, SEEKING_WATER, FLEEING
      const distToTarget = Math.hypot(b.targetXZ.x - e.position.x, b.targetXZ.y - e.position.z);

      if (b.state === 'SEEKING_WATER' && b.drinkSpot && distToTarget < 0.75) {
        b.state = 'DRINKING';
        b.stateTimer = 7.5 + this.rng() * 4.5;
        b.rippleTimer = 0.25;
        e.setMotion('drink', b.drinkSpot.faceDir.x, b.drinkSpot.faceDir.z, 0, dt, 4.0);
        continue;
      }

      if (distToTarget < 1.35 || b.stateTimer <= 0) {
        this.transitionState(b);
        continue;
      }

      // Compute steering forces
      this.tmpGoal.set(b.targetXZ.x - e.position.x, b.targetXZ.y - e.position.z).normalize();
      this.computeObstacleAvoidance(e.position.x, e.position.z, e.forward.x, e.forward.z, this.tmpAvoid);

      // Herd separation & soft cohesion
      this.tmpSep.set(0, 0);
      this.tmpCoh.set(0, 0);
      let cohCount = 0;
      for (let j = 0; j < this.brains.length; j++) {
        if (i === j) continue;
        const other = this.brains[j].entity;
        const dx = e.position.x - other.position.x;
        const dz = e.position.z - other.position.z;
        const d = Math.hypot(dx, dz);
        if (d < 2.8 && d > 1e-4) {
          const push = (2.8 - d) / 2.8;
          this.tmpSep.x += (dx / d) * push * 2.2;
          this.tmpSep.y += (dz / d) * push * 2.2;
        } else if (d > 14 && d < 42 && b.state === 'WANDERING') {
          this.tmpCoh.x += -dx / d;
          this.tmpCoh.y += -dz / d;
          cohCount++;
        }
      }
      if (cohCount > 0) {
        this.tmpCoh.multiplyScalar(0.18 / cohCount);
      }

      this.tmpSteer.copy(this.tmpGoal).add(this.tmpAvoid).add(this.tmpSep).add(this.tmpCoh);

      // River & steep-slope & boundary avoidance
      const lookX = e.position.x + this.tmpSteer.x * 2.4;
      const lookZ = e.position.z + this.tmpSteer.y * 2.4;
      const lookBankDist = this.terrain.getRiverDistanceAt(lookX, lookZ);
      const lookHeight = this.terrain.getHeightAt(lookX, lookZ);
      const needsRiverAvoid =
        b.state !== 'SEEKING_WATER'
          ? lookBankDist < 2.2 || lookHeight < 0.14
          : distToTarget > 2.2 && (lookBankDist < 0.9 || lookHeight < 0.0);
      if (needsRiverAvoid) {
        const c = this.river.getClosestPoint(e.position.x, e.position.z);
        const awayX = e.position.x - c.point.x;
        const awayZ = e.position.z - c.point.z;
        const len = Math.hypot(awayX, awayZ) || 1;
        this.tmpSteer.x += (awayX / len) * 2.8;
        this.tmpSteer.y += (awayZ / len) * 2.8;
      }

      if (this.terrain.getSlopeAt(lookX, lookZ) > 0.38 || Math.hypot(e.position.x, e.position.z) > 72) {
        // Nudge gently back toward central valley (2, 16)
        const toCenterX = 2 - e.position.x;
        const toCenterZ = 16 - e.position.z;
        const len = Math.hypot(toCenterX, toCenterZ) || 1;
        this.tmpSteer.x += (toCenterX / len) * 1.8;
        this.tmpSteer.y += (toCenterZ / len) * 1.8;
      }

      if (this.tmpSteer.lengthSq() < 1e-5) {
        this.tmpSteer.copy(this.tmpGoal);
      } else {
        this.tmpSteer.normalize();
      }

      const desiredSpeed =
        b.state === 'FLEEING'
          ? 4.35
          : b.state === 'SEEKING_WATER'
            ? distToTarget < 3.0
              ? 1.15
              : 1.75
            : 1.42;

      const animState = b.state === 'FLEEING' ? 'gallop' : 'walk';
      e.setMotion(animState, this.tmpSteer.x, this.tmpSteer.y, desiredSpeed, dt, b.state === 'FLEEING' ? 4.4 : 3.0);

      // Hard non-penetration safety fallback against trunks, boulders, and logs
      this.tmpPos2.set(e.position.x, e.position.z);
      if (this.collision.resolveCircle(this.tmpPos2, 0.52)) {
        e.position.x = this.tmpPos2.x;
        e.position.z = this.tmpPos2.y;
      }

      // Hard dry-bank safety clamp: never allow deer to wade into or submerge in river
      const bankDist = this.terrain.getRiverDistanceAt(e.position.x, e.position.z);
      const groundH = this.terrain.getHeightAt(e.position.x, e.position.z);
      const tooWet =
        b.state !== 'SEEKING_WATER'
          ? bankDist < 2.2 || groundH < 0.05
          : groundH < 0.0;
      if (tooWet) {
        this.pushToDryBank(b);
      }
    }
  }
}
