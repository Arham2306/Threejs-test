import * as THREE from 'three';
import type { ITerrainQuery } from '../core/types';
import { fbm2D, ridgeNoise2D } from '../utils/noise';
import { RiverSystem, WORLD_HALF, WORLD_SIZE } from './RiverSystem';

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export class TerrainSystem implements ITerrainQuery {
  public readonly mesh: THREE.Mesh;
  public readonly worldRadius = 92;
  private readonly river: RiverSystem;
  private readonly segments = 160;
  private readonly heightGrid: Float32Array;
  private readonly gridSize = 161;
  private readonly heightTexture: THREE.DataTexture;

  constructor(river: RiverSystem) {
    this.river = river;
    this.heightGrid = new Float32Array(this.gridSize * this.gridSize);

    const geometry = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, this.segments, this.segments);
    geometry.rotateX(-Math.PI / 2);

    const posAttr = geometry.attributes.position as THREE.BufferAttribute;
    const vertCount = posAttr.count;

    const riverDistArr = new Float32Array(vertCount);
    const colors = new Float32Array(vertCount * 3);

    for (let i = 0; i < vertCount; i++) {
      const x = posAttr.getX(i);
      const z = posAttr.getZ(i);
      const { height, signedBankDist } = this.computeTerrainSample(x, z);
      posAttr.setY(i, height);
      riverDistArr[i] = signedBankDist;

      // Grid storage (PlaneGeometry row order: z from -WORLD_HALF to +WORLD_HALF, x from -WORLD_HALF to +WORLD_HALF)
      this.heightGrid[i] = height;
    }

    geometry.setAttribute('aRiverDist', new THREE.BufferAttribute(riverDistArr, 1));
    geometry.computeVertexNormals();

    const normAttr = geometry.attributes.normal as THREE.BufferAttribute;
    const slopeArr = new Float32Array(vertCount);

    const colRiverbed = new THREE.Color(0x4b4438);
    const colShore = new THREE.Color(0x6e624c);
    const colMeadow = new THREE.Color(0x486234);
    const colForest = new THREE.Color(0x3b492c);
    const colRock = new THREE.Color(0x5b5d57);
    const tmpCol = new THREE.Color();

    for (let i = 0; i < vertCount; i++) {
      const y = posAttr.getY(i);
      const ny = normAttr.getY(i);
      const slope = 1.0 - THREE.MathUtils.clamp(ny, 0, 1);
      slopeArr[i] = slope;
      const bankDist = riverDistArr[i];

      if (bankDist < 0.2) {
        tmpCol.copy(colRiverbed).lerp(colShore, smoothstep(-1.5, 0.2, bankDist));
      } else if (bankDist < 3.2) {
        tmpCol.copy(colShore).lerp(colMeadow, smoothstep(0.2, 3.2, bankDist));
      } else {
        const forestMix = smoothstep(2.2, 7.5, y);
        tmpCol.copy(colMeadow).lerp(colForest, forestMix);
      }

      const rockMix = smoothstep(0.18, 0.42, slope);
      tmpCol.lerp(colRock, rockMix);

      colors[i * 3] = tmpCol.r;
      colors[i * 3 + 1] = tmpCol.g;
      colors[i * 3 + 2] = tmpCol.b;
    }

    geometry.setAttribute('aSlope', new THREE.BufferAttribute(slopeArr, 1));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.02,
    });

    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.name = 'ForestTerrain';
    this.mesh.receiveShadow = true;

    // Store terrain height directly in HalfFloat R channel for single-tap hardware bilinear lookup in WaterMaterial
    const texData = new Uint16Array(this.gridSize * this.gridSize * 4);
    for (let i = 0; i < this.heightGrid.length; i++) {
      texData[i * 4] = THREE.DataUtils.toHalfFloat(this.heightGrid[i]);
      texData[i * 4 + 1] = 0;
      texData[i * 4 + 2] = 0;
      texData[i * 4 + 3] = 15360; // 1.0 in fp16
    }
    this.heightTexture = new THREE.DataTexture(
      texData,
      this.gridSize,
      this.gridSize,
      THREE.RGBAFormat,
      THREE.HalfFloatType,
    );
    this.heightTexture.minFilter = THREE.LinearFilter;
    this.heightTexture.magFilter = THREE.LinearFilter;
    this.heightTexture.wrapS = THREE.ClampToEdgeWrapping;
    this.heightTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.heightTexture.needsUpdate = true;
  }

  private computeTerrainSample(x: number, z: number): { height: number; signedBankDist: number } {
    const riverInfo = this.river.sampleSignedBankDistFast(x, z);
    const bankDist = riverInfo.signedBankDist;

    // Base rolling hills + valley corridor
    const broadHills = fbm2D(x * 0.011 + 11.3, z * 0.011 - 7.1, 4) * 5.2;
    const medUndulation = fbm2D(x * 0.032 - 3.7, z * 0.032 + 5.9, 3) * 1.45;
    const microDetail = fbm2D(x * 0.095, z * 0.095, 2) * 0.24;

    // Valley bowl: gentle near river & central meadow, rising hillsides north/south and perimeter
    const valleyDist = Math.max(0, bankDist);
    const valleyRise = Math.pow(smoothstep(8, 92, valleyDist), 1.45) * 11.5;
    const ridgeDetail = ridgeNoise2D(x * 0.016 + 4.2, z * 0.016 - 2.8, 3) * smoothstep(26, 90, valleyDist) * 4.5;

    // Gentle central meadow flattening around (-30..35, -18..34) for deer grazing
    const meadowMask =
      1.0 -
      smoothstep(18, 48, Math.hypot((x - 4) * 0.85, (z - 6) * 1.05));

    let landHeight = 1.25 + broadHills * (1 - meadowMask * 0.62) + medUndulation * (1 - meadowMask * 0.45) + microDetail + valleyRise + ridgeDetail;
    landHeight = Math.max(landHeight, 0.55);

    // Smooth river channel carving from bankDist = +4.5m down to -1.75m mid-stream
    const bankBlend = smoothstep(-1.4, 5.2, bankDist);
    const channelFactor = 1.0 - smoothstep(-riverInfo.halfWidth * 0.85, 0.3, bankDist);
    const bedDepth = -1.55 - channelFactor * 0.35 + microDetail * 0.32;

    // Smooth transition near shoreline for natural deer drinking access
    const height = THREE.MathUtils.lerp(bedDepth, landHeight, bankBlend);
    return { height, signedBankDist: bankDist };
  }

  public setMaterial(material: THREE.Material): void {
    if (this.mesh.material instanceof THREE.Material) {
      this.mesh.material.dispose();
    }
    this.mesh.material = material;
  }

  public getHeightTexture(): THREE.DataTexture {
    return this.heightTexture;
  }

  public getHeightAt(x: number, z: number): number {
    const fx = THREE.MathUtils.clamp(((x + WORLD_HALF) / WORLD_SIZE) * this.segments, 0, this.segments - 0.001);
    const fz = THREE.MathUtils.clamp(((z + WORLD_HALF) / WORLD_SIZE) * this.segments, 0, this.segments - 0.001);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const tx = fx - x0;
    const tz = fz - z0;

    const stride = this.gridSize;
    const h00 = this.heightGrid[z0 * stride + x0];
    const h10 = this.heightGrid[z0 * stride + x0 + 1];
    const h01 = this.heightGrid[(z0 + 1) * stride + x0];
    const h11 = this.heightGrid[(z0 + 1) * stride + x0 + 1];

    const h0 = h00 + (h10 - h00) * tx;
    const h1 = h01 + (h11 - h01) * tx;
    return h0 + (h1 - h0) * tz;
  }

  public getNormalAt(x: number, z: number, target = new THREE.Vector3()): THREE.Vector3 {
    const eps = 0.6;
    const hL = this.getHeightAt(x - eps, z);
    const hR = this.getHeightAt(x + eps, z);
    const hD = this.getHeightAt(x, z - eps);
    const hU = this.getHeightAt(x, z + eps);
    return target.set(hL - hR, 2 * eps, hD - hU).normalize();
  }

  public getSlopeAt(x: number, z: number): number {
    const n = this.getNormalAt(x, z);
    return 1.0 - THREE.MathUtils.clamp(n.y, 0, 1);
  }

  public getRiverDistanceAt(x: number, z: number): number {
    return this.river.sampleSignedBankDistFast(x, z).signedBankDist;
  }

  public getWaterLevel(): number {
    return this.river.getWaterLevel();
  }

  public isInWater(x: number, z: number): boolean {
    return this.getHeightAt(x, z) < this.river.getWaterLevel() - 0.04;
  }

  public getWorldRadius(): number {
    return this.worldRadius;
  }
}
