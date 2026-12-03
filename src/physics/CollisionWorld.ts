import * as THREE from 'three';
import type { CircleCollider, Collider, ColliderTag, ICollisionWorld, SegmentCollider } from '../core/types';

export class CollisionWorld implements ICollisionWorld {
  private readonly cellSize = 8;
  private readonly cells = new Map<string, Collider[]>();
  private readonly allColliders: Collider[] = [];

  private cellKey(cx: number, cz: number): string {
    return `${cx},${cz}`;
  }

  private insertIntoCells(collider: Collider, minX: number, minZ: number, maxX: number, maxZ: number): void {
    const cx0 = Math.floor(minX / this.cellSize);
    const cz0 = Math.floor(minZ / this.cellSize);
    const cx1 = Math.floor(maxX / this.cellSize);
    const cz1 = Math.floor(maxZ / this.cellSize);

    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = this.cellKey(cx, cz);
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(collider);
      }
    }
  }

  public addCylinder(id: string, x: number, z: number, radius: number, tag: ColliderTag): void {
    const c: CircleCollider = { kind: 'circle', id, x, z, radius, tag };
    this.allColliders.push(c);
    this.insertIntoCells(c, x - radius, z - radius, x + radius, z + radius);
  }

  public addSegment(
    id: string,
    ax: number,
    az: number,
    bx: number,
    bz: number,
    radius: number,
    tag: ColliderTag,
  ): void {
    const c: SegmentCollider = { kind: 'segment', id, ax, az, bx, bz, radius, tag };
    this.allColliders.push(c);
    const minX = Math.min(ax, bx) - radius;
    const maxX = Math.max(ax, bx) + radius;
    const minZ = Math.min(az, bz) - radius;
    const maxZ = Math.max(az, bz) + radius;
    this.insertIntoCells(c, minX, minZ, maxX, maxZ);
  }

  public queryNearby(x: number, z: number, radius: number): Collider[] {
    const cx0 = Math.floor((x - radius) / this.cellSize);
    const cz0 = Math.floor((z - radius) / this.cellSize);
    const cx1 = Math.floor((x + radius) / this.cellSize);
    const cz1 = Math.floor((z + radius) / this.cellSize);

    const seen = new Set<string>();
    const results: Collider[] = [];

    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const bucket = this.cells.get(this.cellKey(cx, cz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const item = bucket[i];
          if (!seen.has(item.id)) {
            seen.add(item.id);
            results.push(item);
          }
        }
      }
    }
    return results;
  }

  private closestPointOnSegment(
    px: number,
    pz: number,
    ax: number,
    az: number,
    bx: number,
    bz: number,
  ): [number, number] {
    const abx = bx - ax;
    const abz = bz - az;
    const lenSq = abx * abx + abz * abz;
    if (lenSq < 1e-6) return [ax, az];
    const t = Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / lenSq));
    return [ax + abx * t, az + abz * t];
  }

  public resolveCircle(pos: THREE.Vector2, radius: number): boolean {
    const nearby = this.queryNearby(pos.x, pos.y, radius + 2.5);
    let collided = false;

    for (let i = 0; i < nearby.length; i++) {
      const col = nearby[i];
      let cx = 0;
      let cz = 0;
      if (col.kind === 'circle') {
        cx = col.x;
        cz = col.z;
      } else {
        [cx, cz] = this.closestPointOnSegment(pos.x, pos.y, col.ax, col.az, col.bx, col.bz);
      }

      const dx = pos.x - cx;
      const dz = pos.y - cz;
      const minDist = radius + col.radius;
      const distSq = dx * dx + dz * dz;

      if (distSq < minDist * minDist) {
        collided = true;
        const dist = Math.sqrt(distSq);
        if (dist > 1e-4) {
          const push = minDist - dist;
          pos.x += (dx / dist) * push;
          pos.y += (dz / dist) * push;
        } else {
          pos.x += minDist;
        }
      }
    }
    return collided;
  }

  public isBlocked(x: number, z: number, radius: number): boolean {
    const nearby = this.queryNearby(x, z, radius + 2.5);
    for (let i = 0; i < nearby.length; i++) {
      const col = nearby[i];
      let cx = 0;
      let cz = 0;
      if (col.kind === 'circle') {
        cx = col.x;
        cz = col.z;
      } else {
        [cx, cz] = this.closestPointOnSegment(x, z, col.ax, col.az, col.bx, col.bz);
      }
      const dx = x - cx;
      const dz = z - cz;
      const minDist = radius + col.radius;
      if (dx * dx + dz * dz < minDist * minDist) {
        return true;
      }
    }
    return false;
  }

  public getColliderCount(): number {
    return this.allColliders.length;
  }
}
