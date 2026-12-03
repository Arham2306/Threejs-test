import * as THREE from 'three';
import { BarkType, Tree, TreePreset } from '@dgreenheck/ez-tree';
import type { ICollisionWorld, ITerrainQuery, IUpdatable } from '../core/types';
import { createRng, fbm2D } from '../utils/noise';

export type TreeSpecies = 'oak' | 'birch' | 'pine';

export interface TreePlacement {
  species: TreeSpecies;
  variantIndex: number;
  x: number;
  y: number;
  z: number;
  scale: number;
  yaw: number;
  trunkRadius: number;
  colorTint: THREE.Color;
  boundSphere: THREE.Sphere;
}

interface TreeVariant {
  species: TreeSpecies;
  branchGeoLOD0: THREE.BufferGeometry;
  leafGeoLOD0: THREE.BufferGeometry;
  branchGeoLOD1: THREE.BufferGeometry;
  leafGeoLOD1: THREE.BufferGeometry;
  branchGeoLOD2: THREE.BufferGeometry;
  leafGeoLOD2: THREE.BufferGeometry;
  branchMat: THREE.MeshStandardMaterial;
  leafMat: THREE.MeshStandardMaterial;
  leafDepthMat: THREE.MeshDepthMaterial;
  baseScale: number;
  baseTrunkRadius: number;
}

interface VariantInstancedBatch {
  variant: TreeVariant;
  placements: TreePlacement[];
  branchLOD0: THREE.InstancedMesh;
  leafLOD0: THREE.InstancedMesh;
  branchLOD1: THREE.InstancedMesh;
  leafLOD1: THREE.InstancedMesh;
  branchLOD2: THREE.InstancedMesh;
  leafLOD2: THREE.InstancedMesh;
}

export class ForestSystem implements IUpdatable {
  public readonly group = new THREE.Group();
  private readonly batches: VariantInstancedBatch[] = [];
  private readonly placements: TreePlacement[] = [];
  private readonly windUniforms: Array<{ uTime: { value: number }; uWindStrength: { value: number } }> = [];

  private windEnabled = false;
  private lodEnabled = false;
  private lastLodCamPos = new THREE.Vector3(9999, 9999, 9999);
  private lastLodCamDir = new THREE.Vector3(0, 0, 1);
  private lastQualityScale = -1;

  private readonly lod0DistBase = 24;
  private readonly lod1DistBase = 56;
  private readonly maxDrawDistanceSq = 185 * 185;
  private readonly sunDirection = new THREE.Vector3(0.68, 0.31, -0.66).normalize();

  private visibleTotal = 0;
  private visibleLod0 = 0;
  private visibleLod1 = 0;
  private visibleLod2 = 0;

  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly tmpCamDir = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler();

  constructor(terrain: ITerrainQuery, collision: ICollisionWorld, sunDirection?: THREE.Vector3) {
    this.group.name = 'ForestSystem';
    if (sunDirection) {
      this.sunDirection.copy(sunDirection).normalize();
    }
    const variants = this.buildTreeVariants();
    this.generatePlacements(terrain, collision, variants);
    this.createInstancedBatches(variants);
  }

  public getPlacements(): readonly TreePlacement[] {
    return this.placements;
  }

  private bakeCanopyVolume(leafGeo: THREE.BufferGeometry): void {
    leafGeo.computeBoundingBox();
    const box = leafGeo.boundingBox;
    if (!box) return;
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);
    const maxRad = Math.max(size.x * 0.5, size.z * 0.5, 0.5);
    const spanY = Math.max(size.y, 0.5);

    const posAttr = leafGeo.attributes.position as THREE.BufferAttribute;
    const normAttr = leafGeo.attributes.normal as THREE.BufferAttribute | undefined;
    const aoArr = new Float32Array(posAttr.count);
    const outVec = new THREE.Vector3();
    const origNorm = new THREE.Vector3();

    for (let i = 0; i < posAttr.count; i++) {
      const px = posAttr.getX(i);
      const py = posAttr.getY(i);
      const pz = posAttr.getZ(i);

      const dx = px - center.x;
      const dy = py - center.y;
      const dz = pz - center.z;
      const radialDist = THREE.MathUtils.clamp(Math.hypot(dx, dz) / maxRad, 0, 1);
      const heightFrac = THREE.MathUtils.clamp((py - box.min.y) / spanY, 0, 1);
      aoArr[i] = THREE.MathUtils.clamp(0.42 + 0.58 * (radialDist * 0.62 + heightFrac * 0.38), 0.38, 1.08);

      if (normAttr) {
        outVec.set(dx, dy * 1.1, dz);
        if (outVec.lengthSq() > 1e-5) {
          outVec.normalize();
          origNorm.fromBufferAttribute(normAttr, i).lerp(outVec, 0.55).normalize();
          normAttr.setXYZ(i, origNorm.x, origNorm.y, origNorm.z);
        }
      }
    }

    if (normAttr) {
      normAttr.needsUpdate = true;
    }
    leafGeo.setAttribute('aCrownAo', new THREE.BufferAttribute(aoArr, 1));
  }

  private buildVariantFromPreset(
    species: TreeSpecies,
    presetName: keyof typeof TreePreset,
    seed: number,
    baseScale: number,
    barkOverride?: string,
    leafTintHex?: number,
  ): TreeVariant {
    const buildGeo = (lodTier: 0 | 1 | 2) => {
      const tree = new Tree();
      const opts = structuredClone(TreePreset[presetName]);
      opts.seed = seed;
      if (barkOverride) {
        opts.bark.type = barkOverride;
      }

      if (species === 'pine') {
        opts.branch.children[0] = Math.min(opts.branch.children[0], 42);
        opts.branch.sections[0] = 7;
        opts.branch.sections[1] = 4;
        opts.branch.segments[0] = 6;
        opts.branch.segments[1] = 4;
        opts.leaves.count = Math.min(opts.leaves.count, 9);
        opts.leaves.size *= 1.62;
      } else if (species === 'oak') {
        opts.branch.children[0] = Math.min(opts.branch.children[0], 7);
        opts.branch.children[1] = Math.min(opts.branch.children[1], 4);
        opts.branch.sections[0] = Math.min(opts.branch.sections[0], 8);
        opts.branch.sections[1] = Math.min(opts.branch.sections[1], 5);
        opts.branch.sections[2] = Math.min(opts.branch.sections[2], 3);
        opts.branch.segments[0] = Math.min(opts.branch.segments[0], 7);
        opts.leaves.count = Math.min(opts.leaves.count, 10);
        opts.leaves.size *= 1.48;
      } else {
        opts.branch.children[0] = Math.min(opts.branch.children[0], 8);
        opts.branch.children[1] = Math.min(opts.branch.children[1], 4);
        opts.branch.sections[0] = Math.min(opts.branch.sections[0], 8);
        opts.branch.sections[1] = Math.min(opts.branch.sections[1], 5);
        opts.branch.segments[0] = Math.min(opts.branch.segments[0], 6);
        opts.leaves.count = Math.min(opts.leaves.count, 10);
        opts.leaves.size *= 1.50;
      }

      if (lodTier === 1) {
        opts.branch.children[0] = Math.max(4, Math.floor(opts.branch.children[0] * 0.62));
        opts.branch.children[1] = Math.max(2, Math.floor(opts.branch.children[1] * 0.58));
        opts.branch.sections[0] = Math.max(4, Math.floor(opts.branch.sections[0] * 0.55));
        opts.branch.sections[1] = Math.max(3, Math.floor(opts.branch.sections[1] * 0.5));
        opts.branch.sections[2] = Math.max(2, Math.floor(opts.branch.sections[2] * 0.5));
        opts.branch.segments[0] = Math.max(4, Math.floor(opts.branch.segments[0] * 0.6));
        opts.branch.segments[1] = 3;
        opts.branch.segments[2] = 3;
        opts.leaves.count = Math.max(4, Math.floor(opts.leaves.count * 0.48));
        opts.leaves.size *= 1.45;
      } else if (lodTier === 2) {
        // Full distant canopy silhouette without excess quad overdraw
        opts.branch.levels = Math.min(opts.branch.levels, 1);
        opts.branch.children[0] = species === 'pine' ? 12 : 5;
        opts.branch.children[1] = 0;
        opts.branch.sections[0] = 3;
        opts.branch.sections[1] = 2;
        opts.branch.segments[0] = 4;
        opts.branch.segments[1] = 3;
        opts.leaves.count = 3;
        opts.leaves.size *= 1.65;
      }

      tree.loadFromJson(opts as never);
      return tree;
    };

    const tree0 = buildGeo(0);
    const tree1 = buildGeo(1);
    const tree2 = buildGeo(2);

    const srcBranchMat = tree0.branchesMesh.material as THREE.MeshPhongMaterial;
    const srcLeafMat = tree0.leavesMesh.material as THREE.MeshPhongMaterial;

    const branchMat = new THREE.MeshStandardMaterial({
      map: srcBranchMat.map ?? null,
      normalMap: srcBranchMat.normalMap ?? null,
      normalScale: new THREE.Vector2(1.2, 1.2),
      roughnessMap: (srcBranchMat as unknown as { roughnessMap?: THREE.Texture }).roughnessMap ?? null,
      aoMap: srcBranchMat.aoMap ?? null,
      color: species === 'birch' ? new THREE.Color(0xe5e0d4) : srcBranchMat.color.clone(),
      roughness: species === 'birch' ? 0.82 : 0.92,
      metalness: 0.0,
    });
    branchMat.customProgramCacheKey = () => 'forest-branch-ground-v2';

    const leafColor = new THREE.Color(leafTintHex ?? srcLeafMat.color.getHex());
    const leafMat = new THREE.MeshStandardMaterial({
      map: srcLeafMat.map ?? null,
      color: leafColor,
      alphaTest: species === 'pine' ? 0.34 : 0.48,
      side: THREE.DoubleSide,
      roughness: 0.72,
      metalness: 0.0,
    });
    leafMat.customProgramCacheKey = () => 'forest-leaf-sss-ao-v2';

    const leafDepthMat = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: srcLeafMat.map ?? null,
      alphaTest: species === 'pine' ? 0.34 : 0.48,
    });
    leafDepthMat.customProgramCacheKey = () => 'forest-leaf-depth-v2';

    this.injectWindShader(branchMat, leafMat, leafDepthMat, species === 'pine' ? 0.35 : 0.6);

    const branchGeoLOD0 = tree0.branchesMesh.geometry.clone();
    const leafGeoLOD0 = tree0.leavesMesh.geometry.clone();
    const branchGeoLOD1 = tree1.branchesMesh.geometry.clone();
    const leafGeoLOD1 = tree1.leavesMesh.geometry.clone();
    const branchGeoLOD2 = tree2.branchesMesh.geometry.clone();
    const leafGeoLOD2 = tree2.leavesMesh.geometry.clone();

    this.bakeCanopyVolume(leafGeoLOD0);
    this.bakeCanopyVolume(leafGeoLOD1);
    this.bakeCanopyVolume(leafGeoLOD2);

    const baseTrunkRadius = tree0.options.branch.radius[0] * baseScale;

    for (const t of [tree0, tree1, tree2]) {
      t.branchesMesh.geometry.dispose();
      t.leavesMesh.geometry.dispose();
      (t.branchesMesh.material as THREE.Material).dispose();
      (t.leavesMesh.material as THREE.Material).dispose();
    }

    return {
      species,
      branchGeoLOD0,
      leafGeoLOD0,
      branchGeoLOD1,
      leafGeoLOD1,
      branchGeoLOD2,
      leafGeoLOD2,
      branchMat,
      leafMat,
      leafDepthMat,
      baseScale,
      baseTrunkRadius,
    };
  }

  private injectWindShader(
    branchMat: THREE.MeshStandardMaterial,
    leafMat: THREE.MeshStandardMaterial,
    leafDepthMat: THREE.MeshDepthMaterial,
    flutterScale: number,
  ): void {
    const sharedUniforms = {
      uTime: { value: 0 },
      uWindStrength: { value: 0.0 },
    };
    this.windUniforms.push(sharedUniforms);

    branchMat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = sharedUniforms.uTime;
      shader.uniforms.uWindStrength = sharedUniforms.uWindStrength;
      shader.vertexShader =
        `
        uniform float uTime;
        uniform float uWindStrength;
        varying float vTrunkLocalY;
        ` + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vTrunkLocalY = position.y;
        vec4 instWorldPos = vec4(0.0, 0.0, 0.0, 1.0);
        #ifdef USE_INSTANCING
          instWorldPos = instanceMatrix * instWorldPos;
        #endif
        float trunkPhase = instWorldPos.x * 0.14 + instWorldPos.z * 0.11;
        float heightFactor = clamp(position.y * 0.018, 0.0, 1.0);
        float bend = heightFactor * heightFactor * uWindStrength * 1.15;
        transformed.x += sin(uTime * 1.1 + trunkPhase) * bend;
        transformed.z += cos(uTime * 0.87 + trunkPhase * 1.3) * bend * 0.65;
        `,
      );
      shader.fragmentShader =
        `
        varying float vTrunkLocalY;
        ` + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
        #include <map_fragment>
        diffuseColor.rgb *= mix(0.48, 1.0, smoothstep(0.0, 2.2, vTrunkLocalY));
        `,
      );
    };

    const applyLeafWind = (shader: THREE.WebGLProgramParametersWithUniforms, includeTranslucency: boolean) => {
      shader.uniforms.uTime = sharedUniforms.uTime;
      shader.uniforms.uWindStrength = sharedUniforms.uWindStrength;
      shader.vertexShader =
        `
        uniform float uTime;
        uniform float uWindStrength;
        varying float vLeafHeight;
        ${includeTranslucency ? 'attribute float aCrownAo; varying float vCrownAo; varying vec3 vLeafWorldPos;' : ''}
        ` + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vec4 instOrigin = vec4(0.0, 0.0, 0.0, 1.0);
        #ifdef USE_INSTANCING
          instOrigin = instanceMatrix * instOrigin;
        #endif
        float phase = instOrigin.x * 0.14 + instOrigin.z * 0.11;
        float hFrac = clamp(position.y * 0.018, 0.0, 1.0);
        vLeafHeight = hFrac;
        float sway = hFrac * hFrac * uWindStrength * 1.15;
        float flutter = uWindStrength * ${flutterScale.toFixed(2)} * (0.4 + 0.6 * uv.y);
        transformed.x += sin(uTime * 1.1 + phase) * sway + sin(uTime * 3.1 + position.x * 0.45 + phase) * flutter;
        transformed.z += cos(uTime * 0.87 + phase * 1.3) * sway * 0.65 + cos(uTime * 2.6 + position.z * 0.45) * flutter;
        transformed.y += sin(uTime * 3.6 + position.x * 0.35 + position.z * 0.35) * flutter * 0.35;
        ${
          includeTranslucency
            ? `
        vCrownAo = aCrownAo;
        vec4 leafWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          leafWp = instanceMatrix * leafWp;
        #endif
        vLeafWorldPos = (modelMatrix * leafWp).xyz;
        `
            : ''
        }
        `,
      );

      if (includeTranslucency) {
        shader.uniforms.uSunDir = { value: this.sunDirection };
        shader.fragmentShader =
          `
          uniform vec3 uSunDir;
          varying float vLeafHeight;
          varying float vCrownAo;
          varying vec3 vLeafWorldPos;
          ` + shader.fragmentShader;
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <lights_fragment_end>',
          `
          #include <lights_fragment_end>
          reflectedLight.indirectDiffuse *= vCrownAo;
          reflectedLight.directDiffuse *= mix(0.60, 1.08, vCrownAo);

          vec3 leafV = normalize(cameraPosition - vLeafWorldPos);
          float backLight = pow(clamp(dot(-leafV, uSunDir), 0.0, 1.0), 3.0);
          float topLight = smoothstep(0.25, 0.95, vLeafHeight);
          vec3 sssTint = vec3(0.92, 0.86, 0.30);
          reflectedLight.directDiffuse += diffuseColor.rgb * sssTint * (backLight * 0.68 + topLight * 0.20) * vCrownAo;
          `,
        );
      }
    };

    leafMat.onBeforeCompile = (shader) => applyLeafWind(shader, true);
    leafDepthMat.onBeforeCompile = (shader) => applyLeafWind(shader, false);
  }

  private buildTreeVariants(): Record<TreeSpecies, TreeVariant[]> {
    return {
      oak: [
        this.buildVariantFromPreset('oak', 'Oak Medium', 35729, 0.24, BarkType.Oak, 0xb8c47a),
        this.buildVariantFromPreset('oak', 'Oak Medium', 81402, 0.26, BarkType.Oak, 0xa8ba6d),
        this.buildVariantFromPreset('oak', 'Oak Large', 23399, 0.23, BarkType.Oak, 0xc3c679),
      ],
      birch: [
        this.buildVariantFromPreset('birch', 'Aspen Medium', 18020, 0.21, BarkType.Birch, 0xcad678),
        this.buildVariantFromPreset('birch', 'Aspen Medium', 54119, 0.22, BarkType.Birch, 0xd8d274),
        this.buildVariantFromPreset('birch', 'Aspen Large', 30631, 0.19, BarkType.Birch, 0xc2d170),
      ],
      pine: [
        this.buildVariantFromPreset('pine', 'Pine Medium', 13977, 0.28, BarkType.Pine, 0x8ea97c),
        this.buildVariantFromPreset('pine', 'Pine Medium', 67231, 0.30, BarkType.Pine, 0x809d71),
        this.buildVariantFromPreset('pine', 'Pine Large', 44166, 0.27, BarkType.Pine, 0x93ab80),
      ],
    };
  }

  private generatePlacements(
    terrain: ITerrainQuery,
    collision: ICollisionWorld,
    variants: Record<TreeSpecies, TreeVariant[]>,
  ): void {
    const rng = createRng(20261203);
    const minSpacing = 3.5;
    const candidateCount = 5200;
    const placedXZ: Array<{ x: number; z: number; r: number }> = [];

    const isClear = (x: number, z: number, spacing: number): boolean => {
      for (let i = 0; i < placedXZ.length; i++) {
        const p = placedXZ[i];
        const dx = x - p.x;
        const dz = z - p.z;
        const d = spacing + p.r;
        if (dx * dx + dz * dz < d * d) return false;
      }
      return true;
    };

    for (let i = 0; i < candidateCount && this.placements.length < 480; i++) {
      const angle = rng() * Math.PI * 2;
      const dist = 5.5 + Math.sqrt(rng()) * 107.5;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;

      const bankDist = terrain.getRiverDistanceAt(x, z);
      if (bankDist < 3.2) continue;

      const y = terrain.getHeightAt(x, z);
      if (y < 0.35) continue;

      const slope = terrain.getSlopeAt(x, z);
      if (slope > 0.44) continue;

      const meadowDist = Math.hypot((x - 4) * 0.85, (z - 12) * 1.15);
      if (meadowDist < 15.0 && rng() < 0.86) continue;

      let species: TreeSpecies;
      const forestPatch = fbm2D(x * 0.045, z * 0.045, 2);

      if (bankDist < 22 && y < 4.0 && forestPatch > -0.25) {
        species = rng() < 0.62 ? 'birch' : 'oak';
      } else if (y > 3.6 || dist > 54) {
        species = rng() < 0.68 ? 'pine' : 'oak';
      } else {
        const roll = rng();
        if (roll < 0.40) species = 'oak';
        else if (roll < 0.70) species = 'birch';
        else species = 'pine';
      }

      const speciesVariants = variants[species];
      const variantIndex = Math.floor(rng() * speciesVariants.length);
      const v = speciesVariants[variantIndex];

      const spacingReq = species === 'birch' ? 2.8 : species === 'pine' ? 3.2 : minSpacing;
      if (!isClear(x, z, spacingReq)) continue;

      const scaleJitter = 0.82 + rng() * 0.38;
      const scale = v.baseScale * scaleJitter;
      const trunkRadius = Math.max(0.24, v.baseTrunkRadius * scaleJitter * 1.1);

      const tint = new THREE.Color(1, 1, 1);
      const warmShift = (rng() - 0.5) * 0.14;
      tint.offsetHSL(warmShift * 0.08, (rng() - 0.5) * 0.08, (rng() - 0.5) * 0.09);

      const py = y - 0.12;
      this.placements.push({
        species,
        variantIndex,
        x,
        y: py,
        z,
        scale,
        yaw: rng() * Math.PI * 2,
        trunkRadius,
        colorTint: tint,
        boundSphere: new THREE.Sphere(new THREE.Vector3(x, py + 7.5, z), 10.5),
      });

      placedXZ.push({ x, z, r: species === 'birch' ? 1.45 : 1.95 });
      collision.addCylinder(`tree-${this.placements.length}`, x, z, trunkRadius, 'tree');
    }
  }

  private createInstancedBatches(variants: Record<TreeSpecies, TreeVariant[]>): void {
    const speciesList: TreeSpecies[] = ['oak', 'birch', 'pine'];

    for (const species of speciesList) {
      const list = variants[species];
      list.forEach((variant, variantIndex) => {
        const items = this.placements.filter(
          (p) => p.species === species && p.variantIndex === variantIndex,
        );
        if (items.length === 0) return;

        const maxCount = items.length;
        const branchLOD0 = new THREE.InstancedMesh(variant.branchGeoLOD0, variant.branchMat, maxCount);
        const leafLOD0 = new THREE.InstancedMesh(variant.leafGeoLOD0, variant.leafMat, maxCount);
        const branchLOD1 = new THREE.InstancedMesh(variant.branchGeoLOD1, variant.branchMat, maxCount);
        const leafLOD1 = new THREE.InstancedMesh(variant.leafGeoLOD1, variant.leafMat, maxCount);
        const branchLOD2 = new THREE.InstancedMesh(variant.branchGeoLOD2, variant.branchMat, maxCount);
        const leafLOD2 = new THREE.InstancedMesh(variant.leafGeoLOD2, variant.leafMat, maxCount);

        for (const im of [branchLOD0, leafLOD0, branchLOD1]) {
          im.castShadow = true;
          im.receiveShadow = true;
          im.frustumCulled = false;
        }
        for (const im of [leafLOD1, branchLOD2, leafLOD2]) {
          im.castShadow = false;
          im.receiveShadow = true;
          im.frustumCulled = false;
        }
        leafLOD0.customDepthMaterial = variant.leafDepthMat;

        items.forEach((p, idx) => {
          this.tmpEuler.set(0, p.yaw, 0);
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpPos.set(p.x, p.y, p.z);
          this.tmpScale.setScalar(p.scale);
          this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

          branchLOD0.setMatrixAt(idx, this.tmpMat);
          leafLOD0.setMatrixAt(idx, this.tmpMat);
          leafLOD0.setColorAt(idx, p.colorTint);
        });

        branchLOD0.count = maxCount;
        leafLOD0.count = maxCount;
        branchLOD1.count = 0;
        leafLOD1.count = 0;
        branchLOD2.count = 0;
        leafLOD2.count = 0;

        branchLOD0.instanceMatrix.needsUpdate = true;
        leafLOD0.instanceMatrix.needsUpdate = true;
        if (leafLOD0.instanceColor) leafLOD0.instanceColor.needsUpdate = true;

        this.group.add(branchLOD0, leafLOD0, branchLOD1, leafLOD1, branchLOD2, leafLOD2);
        this.batches.push({
          variant,
          placements: items,
          branchLOD0,
          leafLOD0,
          branchLOD1,
          leafLOD1,
          branchLOD2,
          leafLOD2,
        });
      });
    }

    this.visibleTotal = this.placements.length;
    this.visibleLod0 = this.placements.length;
  }

  public setWindEnabled(enabled: boolean, strength = 0.55): void {
    this.windEnabled = enabled;
    const val = enabled ? strength : 0;
    for (const u of this.windUniforms) {
      u.uWindStrength.value = val;
    }
  }

  public setLODEnabled(enabled: boolean): void {
    this.lodEnabled = enabled;
    this.lastLodCamPos.set(9999, 9999, 9999);
  }

  public setMidShadowEnabled(enabled: boolean): void {
    for (let i = 0; i < this.batches.length; i++) {
      this.batches[i].branchLOD1.castShadow = enabled;
    }
  }

  public updateLOD(camera: THREE.Camera, qualityLodScale = 1.0, shadowFocus?: THREE.Vector3): void {
    if (!this.lodEnabled) return;

    camera.getWorldDirection(this.tmpCamDir);
    const moved = this.lastLodCamPos.distanceToSquared(camera.position) > 4.0;
    const turned = this.lastLodCamDir.dot(this.tmpCamDir) < 0.994;
    const qualChanged = Math.abs(qualityLodScale - this.lastQualityScale) > 0.01;
    if (!moved && !turned && !qualChanged) return;

    this.lastLodCamPos.copy(camera.position);
    this.lastLodCamDir.copy(this.tmpCamDir);
    this.lastQualityScale = qualityLodScale;

    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    const lod0Sq = Math.pow(this.lod0DistBase * qualityLodScale, 2);
    const lod1Sq = Math.pow(this.lod1DistBase * qualityLodScale, 2);
    const shadowFocusSq = 30 * 30;

    let n0 = 0;
    let n1 = 0;
    let n2 = 0;

    for (const batch of this.batches) {
      let c0 = 0;
      let c1 = 0;
      let c2 = 0;

      for (let i = 0; i < batch.placements.length; i++) {
        const p = batch.placements[i];
        const dx = p.x - camera.position.x;
        const dz = p.z - camera.position.z;
        const dSq = dx * dx + dz * dz;
        if (dSq > this.maxDrawDistanceSq) continue;

        const inView = this.frustum.intersectsSphere(p.boundSphere);
        const nearShadowCaster =
          shadowFocus !== undefined &&
          Math.pow(p.x - shadowFocus.x, 2) + Math.pow(p.z - shadowFocus.z, 2) < shadowFocusSq;

        if (!inView && !nearShadowCaster) continue;

        this.tmpEuler.set(0, p.yaw, 0);
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.tmpPos.set(p.x, p.y, p.z);
        this.tmpScale.setScalar(p.scale);
        this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

        if (dSq <= lod0Sq) {
          batch.branchLOD0.setMatrixAt(c0, this.tmpMat);
          batch.leafLOD0.setMatrixAt(c0, this.tmpMat);
          batch.leafLOD0.setColorAt(c0, p.colorTint);
          c0++;
        } else if (dSq <= lod1Sq || nearShadowCaster) {
          batch.branchLOD1.setMatrixAt(c1, this.tmpMat);
          batch.leafLOD1.setMatrixAt(c1, this.tmpMat);
          batch.leafLOD1.setColorAt(c1, p.colorTint);
          c1++;
        } else {
          batch.branchLOD2.setMatrixAt(c2, this.tmpMat);
          batch.leafLOD2.setMatrixAt(c2, this.tmpMat);
          batch.leafLOD2.setColorAt(c2, p.colorTint);
          c2++;
        }
      }

      batch.branchLOD0.count = c0;
      batch.leafLOD0.count = c0;
      batch.branchLOD0.visible = c0 > 0;
      batch.leafLOD0.visible = c0 > 0;

      batch.branchLOD1.count = c1;
      batch.leafLOD1.count = c1;
      batch.branchLOD1.visible = c1 > 0;
      batch.leafLOD1.visible = c1 > 0;

      batch.branchLOD2.count = c2;
      batch.leafLOD2.count = c2;
      batch.branchLOD2.visible = c2 > 0;
      batch.leafLOD2.visible = c2 > 0;

      if (c0 > 0) {
        batch.branchLOD0.instanceMatrix.needsUpdate = true;
        batch.leafLOD0.instanceMatrix.needsUpdate = true;
        if (batch.leafLOD0.instanceColor) batch.leafLOD0.instanceColor.needsUpdate = true;
      }
      if (c1 > 0) {
        batch.branchLOD1.instanceMatrix.needsUpdate = true;
        batch.leafLOD1.instanceMatrix.needsUpdate = true;
        if (batch.leafLOD1.instanceColor) batch.leafLOD1.instanceColor.needsUpdate = true;
      }
      if (c2 > 0) {
        batch.branchLOD2.instanceMatrix.needsUpdate = true;
        batch.leafLOD2.instanceMatrix.needsUpdate = true;
        if (batch.leafLOD2.instanceColor) batch.leafLOD2.instanceColor.needsUpdate = true;
      }

      n0 += c0;
      n1 += c1;
      n2 += c2;
    }

    this.visibleLod0 = n0;
    this.visibleLod1 = n1;
    this.visibleLod2 = n2;
    this.visibleTotal = n0 + n1 + n2;
  }

  public getTreeCount(): number {
    return this.placements.length;
  }

  public getVisibleTreeCounts(): { total: number; lod0: number; lod1: number; lod2: number } {
    return {
      total: this.visibleTotal,
      lod0: this.visibleLod0,
      lod1: this.visibleLod1,
      lod2: this.visibleLod2,
    };
  }

  public getSpeciesCounts(): Record<TreeSpecies, number> {
    let oak = 0;
    let birch = 0;
    let pine = 0;
    for (const p of this.placements) {
      if (p.species === 'oak') oak++;
      else if (p.species === 'birch') birch++;
      else pine++;
    }
    return { oak, birch, pine };
  }

  public update(_dt: number, elapsed: number): void {
    if (!this.windEnabled) return;
    for (let i = 0; i < this.windUniforms.length; i++) {
      this.windUniforms[i].uTime.value = elapsed;
    }
  }
}
