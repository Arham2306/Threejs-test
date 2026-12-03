import * as THREE from 'three';
import type { AssetLoader } from '../core/AssetLoader';
import type { ICollisionWorld, IRiverQuery, ITerrainQuery } from '../core/types';
import { createRng } from '../utils/noise';

interface ExtractedAssetMesh {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  size: THREE.Vector3;
}

export interface RiverObstacle {
  x: number;
  z: number;
  radius: number;
  midStream?: boolean;
}

export interface HeroLogInfo {
  position: THREE.Vector3;
  yaw: number;
  length: number;
}

export class PropsSystem {
  public readonly group = new THREE.Group();
  private readonly riverObstacles: RiverObstacle[] = [];
  private heroLog: HeroLogInfo = {
    position: new THREE.Vector3(-12, 1.0, 26),
    yaw: 0.45,
    length: 5.5,
  };

  private constructor() {
    this.group.name = 'PropsSystem';
  }

  public static async create(
    loader: AssetLoader,
    terrain: ITerrainQuery,
    river: IRiverQuery,
    collision: ICollisionWorld,
  ): Promise<PropsSystem> {
    const sys = new PropsSystem();
    await sys.build(loader, terrain, river, collision);
    return sys;
  }

  private extractCenteredMeshes(root: THREE.Object3D): ExtractedAssetMesh[] {
    root.updateMatrixWorld(true);
    const list: ExtractedAssetMesh[] = [];
    const box = new THREE.Box3();
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();

    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const geo = obj.geometry.clone();
      // Bake any local node transforms into geometry so instancing is clean
      obj.updateWorldMatrix(true, false);
      geo.applyMatrix4(obj.matrixWorld);
      geo.computeBoundingBox();
      if (!geo.boundingBox) return;

      box.copy(geo.boundingBox);
      box.getSize(size);
      box.getCenter(center);

      // Re-pivot so (centerX, minY, centerZ) is at origin
      geo.translate(-center.x, -box.min.y, -center.z);
      geo.computeBoundingBox();
      geo.computeBoundingSphere();

      const mat = obj.material instanceof THREE.Material ? obj.material.clone() : new THREE.MeshStandardMaterial();
      if (mat instanceof THREE.MeshStandardMaterial) {
        mat.needsUpdate = true;
      }

      list.push({
        geometry: geo,
        material: mat,
        size: size.clone(),
      });
    });

    return list;
  }

  private async build(
    loader: AssetLoader,
    terrain: ITerrainQuery,
    river: IRiverQuery,
    collision: ICollisionWorld,
  ): Promise<void> {
    const [mossRockGltf, rock07Gltf, rock09Gltf, logGltf, stumpGltf, branchGltf] = await Promise.all([
      loader.loadGLTF('/assets/models/env/rock_moss_set_01/rock_moss_set_01_opt.glb', 'Mossy boulders'),
      loader.loadGLTF('/assets/models/env/rock_07/rock_07_opt.glb', 'River boulder 07'),
      loader.loadGLTF('/assets/models/env/rock_09/rock_09_opt.glb', 'Shore stone 09'),
      loader.loadGLTF('/assets/models/env/dead_tree_trunk/dead_tree_trunk_opt2.glb', 'Fallen logs'),
      loader.loadGLTF('/assets/models/env/tree_stump_01/tree_stump_01_opt2.glb', 'Tree stumps'),
      loader.loadGLTF('/assets/models/env/dry_branches_medium_01/dry_branches_medium_01_opt.glb', 'Fallen branches'),
    ]);

    const mossRocks = this.extractCenteredMeshes(mossRockGltf.scene);
    const rock07 = this.extractCenteredMeshes(rock07Gltf.scene);
    const rock09 = this.extractCenteredMeshes(rock09Gltf.scene);
    const logs = this.extractCenteredMeshes(logGltf.scene);
    const stumps = this.extractCenteredMeshes(stumpGltf.scene);
    const branches = this.extractCenteredMeshes(branchGltf.scene);

    const rng = createRng(99401);

    this.placeRocks(mossRocks, rock07, rock09, terrain, river, collision, rng);
    this.placeFallenLogs(logs, terrain, collision, rng);
    this.placeStumps(stumps, terrain, collision, rng);
    this.placeBranches(branches, terrain, rng);
  }

  private injectWetRockShader(mat: THREE.MeshStandardMaterial): void {
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader =
        `
        varying vec3 vRockWorldPos;
        ` + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vec4 rockWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          rockWp = instanceMatrix * rockWp;
        #endif
        vRockWorldPos = (modelMatrix * rockWp).xyz;
        `,
      );

      shader.fragmentShader =
        `
        varying vec3 vRockWorldPos;
        ` + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
        #include <map_fragment>
        float wetRipple = 0.045 * sin(vRockWorldPos.x * 3.4 + vRockWorldPos.z * 2.9)
                        + 0.025 * cos(vRockWorldPos.x * 6.7 - vRockWorldPos.z * 5.3);
        float wetZone = 1.0 - smoothstep(-0.04, 0.36 + wetRipple, vRockWorldPos.y);
        float rockSubmerged = 1.0 - smoothstep(-0.22, 0.03, vRockWorldPos.y);
        diffuseColor.rgb *= mix(1.0, 0.46, max(wetZone * 0.92, rockSubmerged));
        `,
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `
        #include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.14, clamp(wetZone * (1.0 - rockSubmerged * 0.65), 0.0, 1.0));
        `,
      );
    };
    mat.customProgramCacheKey = () => 'river-rock-wetline-v1';
  }

  private placeRocks(
    mossRocks: ExtractedAssetMesh[],
    rock07: ExtractedAssetMesh[],
    rock09: ExtractedAssetMesh[],
    terrain: ITerrainQuery,
    river: IRiverQuery,
    collision: ICollisionWorld,
    rng: () => number,
  ): void {
    const up = new THREE.Vector3(0, 1, 0);
    const normal = new THREE.Vector3();
    const alignQuat = new THREE.Quaternion();
    const yawQuat = new THREE.Quaternion();
    const finalQuat = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scaleVec = new THREE.Vector3();
    const mat = new THREE.Matrix4();

    // 1. Mossy forest & riverbank boulders (6 variants from rock_moss_set_01)
    const mossMatrices: THREE.Matrix4[][] = mossRocks.map(() => []);
    for (let i = 0; i < 68; i++) {
      const alongRiver = i < 42;
      let x = 0;
      let z = 0;
      if (alongRiver) {
        const u = 0.08 + rng() * 0.84;
        const cPt = river.sampleCurveAt(u);
        const side = rng() < 0.5 ? -1 : 1;
        const offset = cPt.halfWidth + (rng() < 0.35 ? -1.1 + rng() * 1.6 : 0.6 + rng() * 5.0);
        const nx = -cPt.tangent.z * side;
        const nz = cPt.tangent.x * side;
        x = cPt.point.x + nx * offset;
        z = cPt.point.z + nz * offset;
      } else {
        const ang = rng() * Math.PI * 2;
        const rad = 18 + rng() * 72;
        x = Math.cos(ang) * rad;
        z = Math.sin(ang) * rad;
      }

      const y = terrain.getHeightAt(x, z);
      const vIdx = Math.floor(rng() * mossRocks.length);
      const asset = mossRocks[vIdx];
      const s = 0.48 + rng() * 0.62;
      const footprint = Math.max(asset.size.x, asset.size.z) * s * 0.42;

      // Avoid blocking drinking spots
      const nearDrink = river.getDrinkingSpots().some((d) => Math.hypot(d.standPos.x - x, d.standPos.z - z) < 3.8);
      if (nearDrink) continue;
      if (collision.isBlocked(x, z, footprint * 0.7)) continue;

      terrain.getNormalAt(x, z, normal);
      alignQuat.setFromUnitVectors(up, normal.lerp(up, 0.7).normalize());
      yawQuat.setFromAxisAngle(up, rng() * Math.PI * 2);
      finalQuat.multiplyQuaternions(alignQuat, yawQuat);

      // Embed boulder bases deeper so they never perch/float on sloped banks
      pos.set(x, y - 0.34 * s, z);
      scaleVec.set(s, s * (0.85 + rng() * 0.3), s);
      mat.compose(pos, finalQuat, scaleVec);
      mossMatrices[vIdx].push(mat.clone());

      const topY = pos.y + asset.size.y * scaleVec.y;
      if (y > -0.35) {
        collision.addCylinder(`mossrock-${i}`, x, z, footprint, 'rock');
      }
      if (topY > 0.05 && pos.y < 0.08 && terrain.getRiverDistanceAt(x, z) < 1.8) {
        this.riverObstacles.push({ x, z, radius: Math.max(footprint * 0.88, 0.55), midStream: false });
      }
    }

    // Add 11 deliberate emergent mid-stream river boulders forming 3 natural rapids clusters + accent boulders
    const streamSpecs: Array<{
      u: number;
      lat: number;
      scaleMin: number;
      scaleMax: number;
      topMin: number;
      topMax: number;
    }> = [
      // Solitary upstream boulder
      { u: 0.25, lat: -0.35, scaleMin: 0.90, scaleMax: 1.20, topMin: 0.36, topMax: 0.62 },
      // Rapids Cluster A (Shot 1 & Shot 2 bend)
      { u: 0.33, lat: -0.34, scaleMin: 1.05, scaleMax: 1.32, topMin: 0.45, topMax: 0.72 },
      { u: 0.345, lat: 0.14, scaleMin: 0.92, scaleMax: 1.18, topMin: 0.34, topMax: 0.58 },
      { u: 0.36, lat: 0.52, scaleMin: 0.85, scaleMax: 1.10, topMin: 0.30, topMax: 0.52 },
      // Mid accent boulder
      { u: 0.43, lat: -0.26, scaleMin: 0.95, scaleMax: 1.25, topMin: 0.40, topMax: 0.65 },
      // Rapids Cluster B (Central valley S-chute)
      { u: 0.505, lat: 0.36, scaleMin: 1.05, scaleMax: 1.35, topMin: 0.44, topMax: 0.72 },
      { u: 0.52, lat: -0.08, scaleMin: 0.88, scaleMax: 1.15, topMin: 0.32, topMax: 0.56 },
      { u: 0.538, lat: -0.46, scaleMin: 0.92, scaleMax: 1.18, topMin: 0.36, topMax: 0.60 },
      // Rapids Cluster C
      { u: 0.645, lat: -0.32, scaleMin: 0.98, scaleMax: 1.28, topMin: 0.42, topMax: 0.68 },
      { u: 0.665, lat: 0.18, scaleMin: 0.88, scaleMax: 1.15, topMin: 0.32, topMax: 0.55 },
      // Downstream boulder
      { u: 0.75, lat: -0.34, scaleMin: 0.95, scaleMax: 1.22, topMin: 0.38, topMax: 0.64 },
    ];

    for (let i = 0; i < streamSpecs.length && mossRocks.length > 0; i++) {
      const spec = streamSpecs[i];
      const cPt = river.sampleCurveAt(spec.u);
      const nx = -cPt.tangent.z;
      const nz = cPt.tangent.x;
      const offset = cPt.halfWidth * spec.lat;
      const x = cPt.point.x + nx * offset;
      const z = cPt.point.z + nz * offset;

      const nearDrink = river.getDrinkingSpots().some((d) => Math.hypot(d.standPos.x - x, d.standPos.z - z) < 4.2);
      if (nearDrink) continue;

      const vIdx = i % mossRocks.length;
      const asset = mossRocks[vIdx];
      const s = spec.scaleMin + rng() * (spec.scaleMax - spec.scaleMin);
      const sy = s * (0.95 + rng() * 0.25);
      const footprint = Math.max(asset.size.x, asset.size.z) * s * 0.44;
      const rockHeight = asset.size.y * sy;

      yawQuat.setFromAxisAngle(up, rng() * Math.PI * 2);
      // Anchor boulder base on bed while ensuring top emerges cleanly above waterLevel = 0.0
      const targetTopY = spec.topMin + rng() * (spec.topMax - spec.topMin);
      const baseY = targetTopY - rockHeight;
      pos.set(x, baseY, z);
      scaleVec.set(s, sy, s);
      mat.compose(pos, yawQuat, scaleVec);
      mossMatrices[vIdx].push(mat.clone());

      this.riverObstacles.push({ x, z, radius: Math.max(footprint * 0.92, 0.65), midStream: true });
    }

    mossRocks.forEach((asset, idx) => {
      const list = mossMatrices[idx];
      if (list.length === 0) return;
      if (asset.material instanceof THREE.MeshStandardMaterial) {
        this.injectWetRockShader(asset.material);
      }
      const im = new THREE.InstancedMesh(asset.geometry, asset.material, list.length);
      im.castShadow = true;
      im.receiveShadow = true;
      list.forEach((m, j) => im.setMatrixAt(j, m));
      im.instanceMatrix.needsUpdate = true;
      this.group.add(im);
    });

    // 2. Riverbank pebbles & medium stones (rock_07 & rock_09)
    const placeShoreSet = (assets: ExtractedAssetMesh[], count: number, baseScaleMin: number, baseScaleMax: number, addColliders: boolean) => {
      if (assets.length === 0) return;
      const asset = assets[0];
      const list: THREE.Matrix4[] = [];
      for (let i = 0; i < count; i++) {
        const u = 0.06 + rng() * 0.88;
        const cPt = river.sampleCurveAt(u);
        const side = rng() < 0.5 ? -1 : 1;
        const offset = cPt.halfWidth + (-1.6 + rng() * 4.2);
        const nx = -cPt.tangent.z * side;
        const nz = cPt.tangent.x * side;
        const x = cPt.point.x + nx * offset;
        const z = cPt.point.z + nz * offset;
        const y = terrain.getHeightAt(x, z);

        const s = baseScaleMin + rng() * (baseScaleMax - baseScaleMin);
        terrain.getNormalAt(x, z, normal);
        alignQuat.setFromUnitVectors(up, normal.lerp(up, 0.65).normalize());
        yawQuat.setFromAxisAngle(up, rng() * Math.PI * 2);
        finalQuat.multiplyQuaternions(alignQuat, yawQuat);

        pos.set(x, y - 0.03 * s, z);
        scaleVec.set(s, s * (0.8 + rng() * 0.4), s);
        mat.compose(pos, finalQuat, scaleVec);
        list.push(mat.clone());

        const topY = pos.y + asset.size.y * scaleVec.y;
        if (addColliders && s > (baseScaleMin + baseScaleMax) * 0.58 && y > -0.2) {
          const r = Math.max(asset.size.x, asset.size.z) * s * 0.42;
          if (r > 0.45) {
            collision.addCylinder(`shore-rock-${i}`, x, z, r, 'rock');
          }
        }
        if (addColliders && topY > 0.04 && pos.y < 0.06 && terrain.getRiverDistanceAt(x, z) < 1.6) {
          const r = Math.max(asset.size.x, asset.size.z) * s * 0.36;
          this.riverObstacles.push({ x, z, radius: Math.max(r, 0.45), midStream: false });
        }
      }
      if (asset.material instanceof THREE.MeshStandardMaterial) {
        this.injectWetRockShader(asset.material);
      }
      const im = new THREE.InstancedMesh(asset.geometry, asset.material, list.length);
      im.castShadow = false;
      im.receiveShadow = true;
      list.forEach((m, j) => im.setMatrixAt(j, m));
      im.instanceMatrix.needsUpdate = true;
      this.group.add(im);
    };

    placeShoreSet(rock07, 32, 3.8, 7.2, true);
    placeShoreSet(rock09, 40, 6.5, 11.5, false);

    // Prioritize mid-stream rapids boulders in the top 16 analytical GPU obstacle slots
    this.riverObstacles.sort(
      (a, b) => Number(Boolean(b.midStream)) - Number(Boolean(a.midStream)) || b.radius - a.radius,
    );
  }

  private placeFallenLogs(
    logs: ExtractedAssetMesh[],
    terrain: ITerrainQuery,
    collision: ICollisionWorld,
    rng: () => number,
  ): void {
    if (logs.length === 0) return;
    const asset = logs[0];
    const placements: Array<{ x: number; z: number; yaw: number; scale: number }> = [
      // Hero mossy fallen log in a sunlit woodland clearing for Shot 7 ("Forest Floor")
      { x: -18.0, z: 40.5, yaw: 0.38, scale: 1.85 },
    ];

    for (let i = 0; i < 40 && placements.length < 14; i++) {
      const ang = rng() * Math.PI * 2;
      const rad = 18 + rng() * 68;
      const x = Math.cos(ang) * rad;
      const z = Math.sin(ang) * rad;
      if (terrain.getRiverDistanceAt(x, z) < 6.0) continue;
      if (terrain.getSlopeAt(x, z) > 0.25) continue;
      if (collision.isBlocked(x, z, 5.5)) continue;
      placements.push({
        x,
        z,
        yaw: rng() * Math.PI * 2,
        scale: 1.4 + rng() * 0.65,
      });
    }

    const up = new THREE.Vector3(0, 1, 0);
    const normal = new THREE.Vector3();
    const alignQuat = new THREE.Quaternion();
    const yawQuat = new THREE.Quaternion();
    const finalQuat = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scaleVec = new THREE.Vector3();
    const mat = new THREE.Matrix4();

    const im = new THREE.InstancedMesh(asset.geometry, asset.material, placements.length);
    im.castShadow = true;
    im.receiveShadow = true;

    placements.forEach((p, idx) => {
      const y = terrain.getHeightAt(p.x, p.z);
      terrain.getNormalAt(p.x, p.z, normal);
      alignQuat.setFromUnitVectors(up, normal.lerp(up, 0.35).normalize());
      yawQuat.setFromAxisAngle(up, p.yaw);
      finalQuat.multiplyQuaternions(alignQuat, yawQuat);

      pos.set(p.x, y - 0.06, p.z);
      scaleVec.setScalar(p.scale);
      mat.compose(pos, finalQuat, scaleVec);
      im.setMatrixAt(idx, mat);

      const halfLen = (asset.size.x * p.scale) * 0.46;
      const dx = Math.cos(-p.yaw) * halfLen;
      const dz = Math.sin(-p.yaw) * halfLen;
      collision.addSegment(`log-${idx}`, p.x - dx, p.z - dz, p.x + dx, p.z + dz, 0.45 * p.scale, 'log');

      if (idx === 0) {
        this.heroLog = {
          position: new THREE.Vector3(p.x, y, p.z),
          yaw: p.yaw,
          length: asset.size.x * p.scale,
        };
      }
    });

    im.instanceMatrix.needsUpdate = true;
    this.group.add(im);
  }

  private placeStumps(
    stumps: ExtractedAssetMesh[],
    terrain: ITerrainQuery,
    collision: ICollisionWorld,
    rng: () => number,
  ): void {
    if (stumps.length === 0) return;
    const asset = stumps[0];
    const matrices: THREE.Matrix4[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const normal = new THREE.Vector3();
    const alignQuat = new THREE.Quaternion();
    const yawQuat = new THREE.Quaternion();
    const finalQuat = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scaleVec = new THREE.Vector3();
    const mat = new THREE.Matrix4();

    for (let i = 0; i < 45 && matrices.length < 16; i++) {
      const ang = rng() * Math.PI * 2;
      const rad = 14 + rng() * 68;
      const x = Math.cos(ang) * rad;
      const z = Math.sin(ang) * rad;
      if (terrain.getRiverDistanceAt(x, z) < 4.5) continue;
      if (terrain.getSlopeAt(x, z) > 0.3) continue;
      if (collision.isBlocked(x, z, 1.4)) continue;

      const y = terrain.getHeightAt(x, z);
      const s = 0.85 + rng() * 0.45;
      terrain.getNormalAt(x, z, normal);
      alignQuat.setFromUnitVectors(up, normal.lerp(up, 0.65).normalize());
      yawQuat.setFromAxisAngle(up, rng() * Math.PI * 2);
      finalQuat.multiplyQuaternions(alignQuat, yawQuat);

      pos.set(x, y - 0.14 * s, z);
      scaleVec.setScalar(s);
      mat.compose(pos, finalQuat, scaleVec);
      matrices.push(mat.clone());

      collision.addCylinder(`stump-${i}`, x, z, 0.72 * s, 'stump');
    }

    if (matrices.length > 0) {
      const im = new THREE.InstancedMesh(asset.geometry, asset.material, matrices.length);
      im.castShadow = false;
      im.receiveShadow = true;
      matrices.forEach((m, j) => im.setMatrixAt(j, m));
      im.instanceMatrix.needsUpdate = true;
      this.group.add(im);
    }
  }

  private placeBranches(branches: ExtractedAssetMesh[], terrain: ITerrainQuery, rng: () => number): void {
    if (branches.length === 0) return;
    const batches: THREE.Matrix4[][] = branches.map(() => []);
    const up = new THREE.Vector3(0, 1, 0);
    const normal = new THREE.Vector3();
    const alignQuat = new THREE.Quaternion();
    const yawQuat = new THREE.Quaternion();
    const finalQuat = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scaleVec = new THREE.Vector3();
    const mat = new THREE.Matrix4();

    for (let i = 0; i < 65; i++) {
      const ang = rng() * Math.PI * 2;
      const rad = 10 + rng() * 74;
      const x = Math.cos(ang) * rad;
      const z = Math.sin(ang) * rad;
      if (terrain.getRiverDistanceAt(x, z) < 2.2) continue;
      if (terrain.getSlopeAt(x, z) > 0.35) continue;

      const y = terrain.getHeightAt(x, z);
      const vIdx = i % branches.length;
      const s = 1.2 + rng() * 1.1;
      terrain.getNormalAt(x, z, normal);
      alignQuat.setFromUnitVectors(up, normal.lerp(up, 0.25).normalize());
      yawQuat.setFromAxisAngle(up, rng() * Math.PI * 2);
      finalQuat.multiplyQuaternions(alignQuat, yawQuat);

      pos.set(x, y - 0.02, z);
      scaleVec.setScalar(s);
      mat.compose(pos, finalQuat, scaleVec);
      batches[vIdx].push(mat.clone());
    }

    branches.forEach((asset, idx) => {
      const list = batches[idx];
      if (list.length === 0) return;
      const im = new THREE.InstancedMesh(asset.geometry, asset.material, list.length);
      im.castShadow = false;
      im.receiveShadow = true;
      list.forEach((m, j) => im.setMatrixAt(j, m));
      im.instanceMatrix.needsUpdate = true;
      this.group.add(im);
    });
  }

  public getHeroLog(): HeroLogInfo {
    return this.heroLog;
  }

  public getRiverObstacles(): readonly RiverObstacle[] {
    return this.riverObstacles;
  }
}
