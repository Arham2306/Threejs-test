import * as THREE from 'three';
import type { IRiverQuery, IUpdatable, RiverClosestPoint, RiverDrinkSpot } from '../core/types';
import { createRng } from '../utils/noise';

export const WORLD_SIZE = 240;
export const WORLD_HALF = WORLD_SIZE / 2;
export const MAX_RIVER_ROCKS = 16;
const SDF_RES = 256;

interface RiverSample {
  x: number;
  z: number;
  tx: number;
  tz: number;
  halfWidth: number;
  u: number;
}

export class RiverSystem implements IRiverQuery, IUpdatable {
  public readonly waterLevel = 0.0;
  public readonly curve: THREE.CatmullRomCurve3;
  public readonly group = new THREE.Group();

  private readonly samples: RiverSample[] = [];
  private readonly sdfGrid = new Float32Array(SDF_RES * SDF_RES * 4); // [signedBankDist, halfWidth, flowX, flowZ]
  private readonly drinkingSpots: RiverDrinkSpot[] = [];

  private waterMesh: THREE.Mesh;
  private waterMaterial: THREE.Material;
  private flowWakeTexture: THREE.DataTexture;
  private rippleUniforms: THREE.Vector4[] = Array.from({ length: 8 }, () => new THREE.Vector4(0, 0, -100, 0));
  private readonly gpuRockPos: THREE.Vector4[] = Array.from(
    { length: MAX_RIVER_ROCKS },
    () => new THREE.Vector4(9999, 9999, 0, 0),
  );
  private readonly gpuRockFlow: THREE.Vector4[] = Array.from(
    { length: MAX_RIVER_ROCKS },
    () => new THREE.Vector4(1, 0, 0, 0),
  );
  private sprayPoints: THREE.Points | null = null;
  private sprayMaterial: THREE.ShaderMaterial | null = null;
  private qualityTier = 2;
  private nextRippleIdx = 0;
  private elapsedTime = 0;

  constructor() {
    this.group.name = 'RiverSystem';

    // S-curving natural valley river spanning [-130..+130] along X
    const controlPoints = [
      new THREE.Vector3(-130, 0, -24),
      new THREE.Vector3(-92, 0, -8),
      new THREE.Vector3(-54, 0, 18),
      new THREE.Vector3(-18, 0, 22),
      new THREE.Vector3(16, 0, -4),
      new THREE.Vector3(54, 0, -22),
      new THREE.Vector3(92, 0, -4),
      new THREE.Vector3(130, 0, 16),
    ];
    this.curve = new THREE.CatmullRomCurve3(controlPoints, false, 'catmullrom', 0.5);

    this.buildSamples(320);
    this.buildSDFGrid();
    this.buildDrinkingSpots();
    this.flowWakeTexture = this.buildFlowAndWakeTexture([]);

    const waterGeo = this.buildWaterRibbonGeometry(360, 28);
    this.waterMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x28565b),
      roughness: 0.14,
      metalness: 0.25,
      transparent: true,
      opacity: 0.88,
    });
    this.waterMesh = new THREE.Mesh(waterGeo, this.waterMaterial);
    this.waterMesh.position.y = this.waterLevel;
    this.waterMesh.receiveShadow = true;
    this.group.add(this.waterMesh);
  }

  private computeHalfWidth(u: number): number {
    // Organic widening & narrowing between 6.4m and 9.8m
    return 7.6 + Math.sin(u * Math.PI * 3.1 + 0.4) * 1.4 + Math.cos(u * Math.PI * 5.7) * 0.65;
  }

  private buildSamples(count: number): void {
    const pt = new THREE.Vector3();
    const tan = new THREE.Vector3();
    for (let i = 0; i <= count; i++) {
      const u = i / count;
      this.curve.getPointAt(u, pt);
      this.curve.getTangentAt(u, tan);
      const lenXZ = Math.hypot(tan.x, tan.z) || 1;
      this.samples.push({
        x: pt.x,
        z: pt.z,
        tx: tan.x / lenXZ,
        tz: tan.z / lenXZ,
        halfWidth: this.computeHalfWidth(u),
        u,
      });
    }
  }

  private findClosestSampleExact(x: number, z: number): {
    cx: number;
    cz: number;
    tx: number;
    tz: number;
    centerDist: number;
    halfWidth: number;
    u: number;
  } {
    let bestDistSq = Infinity;
    let bestIdx = 0;
    for (let i = 0; i < this.samples.length; i++) {
      const s = this.samples[i];
      const dx = x - s.x;
      const dz = z - s.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIdx = i;
      }
    }

    // Refine linearly between neighboring samples
    const i0 = Math.max(0, bestIdx - 1);
    const i1 = Math.min(this.samples.length - 1, bestIdx + 1);
    const s0 = this.samples[i0];
    const s1 = this.samples[i1];
    const segX = s1.x - s0.x;
    const segZ = s1.z - s0.z;
    const segLenSq = segX * segX + segZ * segZ;
    let t = 0.5;
    if (segLenSq > 1e-6) {
      t = Math.max(0, Math.min(1, ((x - s0.x) * segX + (z - s0.z) * segZ) / segLenSq));
    }

    const cx = s0.x + segX * t;
    const cz = s0.z + segZ * t;
    const txRaw = s0.tx + (s1.tx - s0.tx) * t;
    const tzRaw = s0.tz + (s1.tz - s0.tz) * t;
    const tLen = Math.hypot(txRaw, tzRaw) || 1;
    const halfWidth = s0.halfWidth + (s1.halfWidth - s0.halfWidth) * t;
    const u = s0.u + (s1.u - s0.u) * t;

    return {
      cx,
      cz,
      tx: txRaw / tLen,
      tz: tzRaw / tLen,
      centerDist: Math.hypot(x - cx, z - cz),
      halfWidth,
      u,
    };
  }

  private buildSDFGrid(): void {
    for (let gz = 0; gz < SDF_RES; gz++) {
      const z = -WORLD_HALF + (gz / (SDF_RES - 1)) * WORLD_SIZE;
      for (let gx = 0; gx < SDF_RES; gx++) {
        const x = -WORLD_HALF + (gx / (SDF_RES - 1)) * WORLD_SIZE;
        const c = this.findClosestSampleExact(x, z);
        const idx = (gz * SDF_RES + gx) * 4;
        this.sdfGrid[idx] = c.centerDist - c.halfWidth;
        this.sdfGrid[idx + 1] = c.halfWidth;
        this.sdfGrid[idx + 2] = c.tx;
        this.sdfGrid[idx + 3] = c.tz;
      }
    }
  }

  /** Fast bilinear lookup for terrain & vegetation generation */
  public sampleSignedBankDistFast(x: number, z: number): {
    signedBankDist: number;
    halfWidth: number;
    flowX: number;
    flowZ: number;
  } {
    const fx = THREE.MathUtils.clamp(((x + WORLD_HALF) / WORLD_SIZE) * (SDF_RES - 1), 0, SDF_RES - 1.001);
    const fz = THREE.MathUtils.clamp(((z + WORLD_HALF) / WORLD_SIZE) * (SDF_RES - 1), 0, SDF_RES - 1.001);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const tx = fx - x0;
    const tz = fz - z0;

    const i00 = (z0 * SDF_RES + x0) * 4;
    const i10 = (z0 * SDF_RES + x0 + 1) * 4;
    const i01 = ((z0 + 1) * SDF_RES + x0) * 4;
    const i11 = ((z0 + 1) * SDF_RES + x0 + 1) * 4;

    const lerp = (k: number) => {
      const a = this.sdfGrid[i00 + k] * (1 - tx) + this.sdfGrid[i10 + k] * tx;
      const b = this.sdfGrid[i01 + k] * (1 - tx) + this.sdfGrid[i11 + k] * tx;
      return a * (1 - tz) + b * tz;
    };

    return {
      signedBankDist: lerp(0),
      halfWidth: lerp(1),
      flowX: lerp(2),
      flowZ: lerp(3),
    };
  }

  private buildDrinkingSpots(): void {
    // Select gentle shoreline locations along the riverbanks in the central valley
    const candidateUs = [0.22, 0.30, 0.38, 0.46, 0.54, 0.62, 0.70, 0.78];
    const sides = [1, -1, 1, -1, 1, -1, 1, -1];

    candidateUs.forEach((u, idx) => {
      const pt = this.curve.getPointAt(u);
      const tan = this.curve.getTangentAt(u).setY(0).normalize();
      const side = sides[idx];
      // Normal perpendicular to river tangent in XZ
      const nx = -tan.z * side;
      const nz = tan.x * side;
      const hw = this.computeHalfWidth(u);

      const standPos = new THREE.Vector3(pt.x + nx * (hw + 1.05), 0, pt.z + nz * (hw + 1.05));
      const waterPos = new THREE.Vector3(pt.x + nx * (hw - 0.55), 0, pt.z + nz * (hw - 0.55));
      const faceDir = new THREE.Vector3(-nx, 0, -nz).normalize();

      this.drinkingSpots.push({
        id: `drink-spot-${idx}`,
        standPos,
        waterPos,
        faceDir,
        riverDist: hw + 1.05,
      });
    });
  }

  private buildWaterRibbonGeometry(lengthSegs: number, widthSegs: number): THREE.BufferGeometry {
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const bankDistAttr: number[] = [];
    const indices: number[] = [];

    const pt = new THREE.Vector3();
    const tan = new THREE.Vector3();

    for (let i = 0; i <= lengthSegs; i++) {
      const u = i / lengthSegs;
      this.curve.getPointAt(u, pt);
      this.curve.getTangentAt(u, tan);
      tan.y = 0;
      tan.normalize();

      const nx = -tan.z;
      const nz = tan.x;
      // Extend ribbon slightly wider than bank so it intersects cleanly beneath shoreline terrain
      const hw = this.computeHalfWidth(u) + 1.8;

      for (let j = 0; j <= widthSegs; j++) {
        const vFrac = j / widthSegs;
        const sideOffset = (vFrac * 2 - 1) * hw;
        const wx = pt.x + nx * sideOffset;
        const wz = pt.z + nz * sideOffset;

        positions.push(wx, 0, wz);
        normals.push(0, 1, 0);
        uvs.push(vFrac, u * 18.0);
        // Approximate inward distance from visible shoreline
        bankDistAttr.push(this.computeHalfWidth(u) - Math.abs(sideOffset));
      }
    }

    const rowStride = widthSegs + 1;
    for (let i = 0; i < lengthSegs; i++) {
      for (let j = 0; j < widthSegs; j++) {
        const a = i * rowStride + j;
        const b = a + 1;
        const c = (i + 1) * rowStride + j;
        const d = c + 1;
        indices.push(a, b, c);
        indices.push(b, d, c);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('aBankDist', new THREE.Float32BufferAttribute(bankDistAttr, 1));
    geo.setIndex(indices);
    return geo;
  }

  public setWaterMaterial(material: THREE.Material): void {
    this.waterMaterial.dispose();
    this.waterMaterial = material;
    this.waterMesh.material = material;
  }

  public setQualityTier(tier: number): void {
    this.qualityTier = tier;
    const mat = this.waterMaterial as THREE.ShaderMaterial;
    if (mat.uniforms?.uQualityTier) {
      mat.uniforms.uQualityTier.value = tier;
    }
    if (this.sprayMaterial?.uniforms?.uQualityTier) {
      this.sprayMaterial.uniforms.uQualityTier.value = tier;
    }
  }

  public getFlowWakeTexture(): THREE.DataTexture {
    return this.flowWakeTexture;
  }

  public getGpuRockPosUniforms(): THREE.Vector4[] {
    return this.gpuRockPos;
  }

  public getGpuRockFlowUniforms(): THREE.Vector4[] {
    return this.gpuRockFlow;
  }

  public setRiverObstacles(obstacles: ReadonlyArray<{ x: number; z: number; radius: number }>): void {
    for (let i = 0; i < MAX_RIVER_ROCKS; i++) {
      if (i < obstacles.length) {
        const ob = obstacles[i];
        const s = this.sampleSignedBankDistFast(ob.x, ob.z);
        const baseSpeed = THREE.MathUtils.lerp(0.45, 1.0, THREE.MathUtils.smoothstep(-s.signedBankDist, 0.0, 3.2));
        this.gpuRockPos[i].set(ob.x, ob.z, ob.radius, 1.0);
        this.gpuRockFlow[i].set(s.flowX, s.flowZ, baseSpeed, (i * 1.6180339) % (Math.PI * 2));
      } else {
        this.gpuRockPos[i].set(9999, 9999, 0, 0);
        this.gpuRockFlow[i].set(1, 0, 0, 0);
      }
    }
    this.buildRockSpraySystem(obstacles.slice(0, MAX_RIVER_ROCKS));
  }

  private buildRockSpraySystem(obstacles: ReadonlyArray<{ x: number; z: number; radius: number }>): void {
    if (this.sprayPoints) {
      this.waterMesh.remove(this.sprayPoints);
      this.sprayPoints.geometry.dispose();
      this.sprayPoints = null;
    }
    if (this.sprayMaterial) {
      this.sprayMaterial.dispose();
      this.sprayMaterial = null;
    }
    if (obstacles.length === 0) return;

    const rng = createRng(74195);
    const dropletsPerRock = 22;
    const positions: number[] = [];
    const velocities: number[] = [];
    const params: number[] = [];

    for (let i = 0; i < obstacles.length; i++) {
      const ob = obstacles[i];
      const s = this.sampleSignedBankDistFast(ob.x, ob.z);
      const baseAngle = Math.atan2(s.flowZ, s.flowX);
      const channelSpeed = THREE.MathUtils.lerp(0.55, 1.05, THREE.MathUtils.smoothstep(-s.signedBankDist, 0.0, 3.2));

      for (let k = 0; k < dropletsPerRock; k++) {
        // Focus droplets along upstream impact arc (+-1.15 rad around incoming vector) and lateral flanks
        const onFlank = k >= 15;
        const relAng = onFlank
          ? (k % 2 === 0 ? 1 : -1) * (Math.PI * 0.5 + (rng() - 0.5) * 0.42)
          : Math.PI + (rng() - 0.5) * 2.2;
        const ang = baseAngle + relAng;
        const rad = ob.radius * (0.94 + rng() * 0.24);
        const px = ob.x + Math.cos(ang) * rad;
        const pz = ob.z + Math.sin(ang) * rad;

        const outX = Math.cos(ang);
        const outZ = Math.sin(ang);
        const speedMag = (0.45 + rng() * 0.75) * channelSpeed;
        const vx = s.flowX * speedMag * 0.85 + outX * (0.28 + rng() * 0.35);
        const vz = s.flowZ * speedMag * 0.85 + outZ * (0.28 + rng() * 0.35);
        const vy = (onFlank ? 0.75 + rng() * 0.75 : 0.95 + rng() * 1.0) * channelSpeed;

        const isMist = k % 3 === 0 ? 1 : 0;
        positions.push(px, 0.03, pz);
        velocities.push(vx, vy, vz);
        params.push(rng(), 0.85 + rng() * 0.60, isMist ? 4.6 + rng() * 2.0 : 2.8 + rng() * 1.8, isMist);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('aVel', new THREE.Float32BufferAttribute(velocities, 3));
    geo.setAttribute('aParams', new THREE.Float32BufferAttribute(params, 4));

    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      toneMapped: true,
      uniforms: {
        uTime: { value: this.elapsedTime },
        uQualityTier: { value: this.qualityTier },
        uWaterLevel: { value: this.waterLevel },
      },
      vertexShader: `
        attribute vec3 aVel;
        attribute vec4 aParams;
        uniform float uTime;
        uniform float uQualityTier;
        uniform float uWaterLevel;
        varying float vLife;
        varying float vIsMist;
        varying float vViewDist;

        void main() {
          float life = fract(uTime * aParams.y + aParams.x);
          vLife = life;
          vIsMist = aParams.w;

          vec3 worldPos = position + aVel * life + vec3(0.0, -2.6 * life * life, 0.0);
          worldPos.y = max(worldPos.y, uWaterLevel - 0.04);

          vec4 mvPosition = modelViewMatrix * vec4(worldPos, 1.0);
          vViewDist = max(-mvPosition.z, 1.0);
          float show = uQualityTier > 0.5 ? 1.0 : 0.0;
          gl_PointSize = show * clamp(aParams.z * 160.0 / vViewDist, 1.5, 18.0);
          gl_Position = projectionMatrix * mvPosition;
        }
      `,
      fragmentShader: `
        uniform float uQualityTier;
        varying float vLife;
        varying float vIsMist;
        varying float vViewDist;

        void main() {
          if (uQualityTier < 0.5) discard;
          vec2 c = gl_PointCoord - 0.5;
          float r = length(c);
          if (r > 0.5) discard;

          float soft = smoothstep(0.5, 0.08, r);
          float fade = sin(vLife * 3.14159265);
          float fogAtten = exp(-max(vViewDist - 15.0, 0.0) * 0.032);
          float alpha = soft * fade * (vIsMist > 0.5 ? 0.22 : 0.46) * fogAtten;
          if (alpha < 0.015) discard;

          vec3 col = mix(vec3(0.92, 0.95, 0.96), vec3(0.96, 0.94, 0.88), vIsMist * 0.5);
          gl_FragColor = vec4(col, alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    const pts = new THREE.Points(geo, mat);
    pts.name = 'RiverRockSpray';
    pts.frustumCulled = false;
    this.waterMesh.add(pts);
    this.sprayPoints = pts;
    this.sprayMaterial = mat;
  }

  public buildFlowAndWakeTexture(obstacles: ReadonlyArray<{ x: number; z: number; radius: number }>): THREE.DataTexture {
    const res = 512;
    const data = new Uint8Array(res * res * 4);

    for (let gz = 0; gz < res; gz++) {
      const z = -WORLD_HALF + (gz / (res - 1)) * WORLD_SIZE;
      for (let gx = 0; gx < res; gx++) {
        const x = -WORLD_HALF + (gx / (res - 1)) * WORLD_SIZE;
        const s = this.sampleSignedBankDistFast(x, z);

        const baseSpeed = THREE.MathUtils.lerp(0.42, 1.0, THREE.MathUtils.smoothstep(-s.signedBankDist, 0.0, 3.2));
        let vx = s.flowX * baseSpeed;
        let vz = s.flowZ * baseSpeed;
        let wakeFoam = 0.0;

        const perpX = -s.flowZ;
        const perpZ = s.flowX;

        for (let i = 0; i < obstacles.length; i++) {
          const ob = obstacles[i];
          const dx = x - ob.x;
          const dz = z - ob.z;
          const d = Math.hypot(dx, dz);
          const maxRange = ob.radius * 5.5 + 2.8;
          if (d > maxRange) continue;

          // Project delta onto undisturbed flow direction (along, across)
          const along = dx * s.flowX + dz * s.flowZ;
          const signedAcross = dx * perpX + dz * perpZ;
          const across = Math.abs(signedAcross);

          // 1. Exact 2D cylinder potential-flow superposition (accelerates through Venturi gaps)
          const a = ob.radius * 0.92;
          const rSafe = Math.max(d, a * 0.85);
          const a2r2 = Math.min((a * a) / (rSafe * rSafe), 1.05);
          const cosT = along / rSafe;
          const sinT = signedAcross / rSafe;
          const cos2T = cosT * cosT - sinT * sinT;
          const sin2T = 2.0 * sinT * cosT;
          const env = 1.0 - THREE.MathUtils.smoothstep(d, ob.radius * 2.2, ob.radius * 4.8);

          const duAlong = -baseSpeed * a2r2 * cos2T * env;
          const duAcross = -baseSpeed * a2r2 * sin2T * env;
          vx += s.flowX * duAlong + perpX * duAcross;
          vz += s.flowZ * duAlong + perpZ * duAcross;

          // 2. Upstream stagnation impact foam collar (tight around rock waterline)
          if (d < ob.radius + 0.55 && along < ob.radius * 0.35) {
            const collar = 1.0 - THREE.MathUtils.smoothstep(d, ob.radius * 0.45, ob.radius + 0.55);
            wakeFoam = Math.max(wakeFoam, collar * 0.88);
          }

          // 3. Downstream Kelvin V-wake arms (+-21 deg) & turbulent leeward eddy core
          const wakeLen = ob.radius * 3.8;
          if (along > -ob.radius * 0.25 && along < wakeLen) {
            const posAlong = Math.max(0, along);
            const coneW = ob.radius * 0.68 + posAlong * 0.36;
            const alongFade = 1.0 - THREE.MathUtils.smoothstep(posAlong, 0.0, wakeLen);
            const edgeDist = Math.abs(across - coneW);
            const vArm = 1.0 - THREE.MathUtils.smoothstep(edgeDist, 0.0, ob.radius * 0.36 + 0.20);
            const eddyCore = (1.0 - THREE.MathUtils.smoothstep(across, 0.0, coneW * 0.85)) * 0.52;
            const plume = Math.max(vArm * 0.82, eddyCore) * alongFade;
            wakeFoam = Math.max(wakeFoam, plume);
          }
        }

        const totalSpeed = Math.hypot(vx, vz);
        // Narrow-gap / flank Venturi acceleration whitewater
        if (totalSpeed > 1.15) {
          wakeFoam = Math.max(wakeFoam, THREE.MathUtils.smoothstep(totalSpeed, 1.15, 1.75) * 0.68);
        }

        const fLen = totalSpeed || 1;
        const fx = vx / fLen;
        const fz = vz / fLen;

        const outIdx = (gz * res + gx) * 4;
        data[outIdx] = THREE.MathUtils.clamp(Math.round((fx * 0.5 + 0.5) * 255), 0, 255);
        data[outIdx + 1] = THREE.MathUtils.clamp(Math.round((fz * 0.5 + 0.5) * 255), 0, 255);
        data[outIdx + 2] = THREE.MathUtils.clamp(Math.round(THREE.MathUtils.clamp(totalSpeed / 1.85, 0, 1) * 255), 0, 255);
        data[outIdx + 3] = THREE.MathUtils.clamp(Math.round(THREE.MathUtils.clamp(wakeFoam, 0, 1) * 255), 0, 255);
      }
    }

    if (this.flowWakeTexture) {
      this.flowWakeTexture.dispose();
    }
    const tex = new THREE.DataTexture(data, res, res, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    this.flowWakeTexture = tex;
    return tex;
  }

  public getWaterMesh(): THREE.Mesh {
    return this.waterMesh;
  }

  public getRippleUniforms(): THREE.Vector4[] {
    return this.rippleUniforms;
  }

  public emitRipple(x: number, z: number, strength = 1.0): void {
    this.rippleUniforms[this.nextRippleIdx].set(x, z, this.elapsedTime, strength);
    this.nextRippleIdx = (this.nextRippleIdx + 1) % this.rippleUniforms.length;
  }

  public getWaterLevel(): number {
    return this.waterLevel;
  }

  public getClosestPoint(x: number, z: number): RiverClosestPoint {
    const c = this.findClosestSampleExact(x, z);
    return {
      point: new THREE.Vector3(c.cx, this.waterLevel, c.cz),
      tangent: new THREE.Vector3(c.tx, 0, c.tz),
      signedBankDist: c.centerDist - c.halfWidth,
      centerDist: c.centerDist,
      halfWidth: c.halfWidth,
      uAlong: c.u,
    };
  }

  public sampleCurveAt(u: number): { point: THREE.Vector3; tangent: THREE.Vector3; halfWidth: number } {
    const uc = THREE.MathUtils.clamp(u, 0, 1);
    const point = this.curve.getPointAt(uc);
    point.y = this.waterLevel;
    const tangent = this.curve.getTangentAt(uc).setY(0).normalize();
    return {
      point,
      tangent,
      halfWidth: this.computeHalfWidth(uc),
    };
  }

  public calibrateDrinkingSpots(getHeightAt: (x: number, z: number) => number): void {
    for (const spot of this.drinkingSpots) {
      // Step outward from river centerline until ground reaches dry shoreline edge (+0.10m .. +0.28m)
      const awayX = -spot.faceDir.x;
      const awayZ = -spot.faceDir.z;
      const c = this.findClosestSampleExact(spot.waterPos.x, spot.waterPos.z);

      let bestDist = c.halfWidth + 4.0;
      for (let d = c.halfWidth + 0.2; d <= c.halfWidth + 7.5; d += 0.2) {
        const tx = c.cx + awayX * d;
        const tz = c.cz + awayZ * d;
        const h = getHeightAt(tx, tz);
        if (h >= 0.12) {
          bestDist = d;
          break;
        }
      }

      const sy = getHeightAt(c.cx + awayX * bestDist, c.cz + awayZ * bestDist);
      spot.standPos.set(c.cx + awayX * bestDist, sy, c.cz + awayZ * bestDist);
      spot.waterPos.set(c.cx + awayX * Math.max(0.5, bestDist - 1.65), this.waterLevel, c.cz + awayZ * Math.max(0.5, bestDist - 1.65));
      spot.riverDist = bestDist;
    }
  }

  public getDrinkingSpots(): readonly RiverDrinkSpot[] {
    return this.drinkingSpots;
  }

  public update(_dt: number, elapsed: number): void {
    this.elapsedTime = elapsed;
    const mat = this.waterMaterial as THREE.ShaderMaterial;
    if (mat.uniforms?.uTime) {
      mat.uniforms.uTime.value = elapsed;
    }
    if (this.sprayMaterial?.uniforms?.uTime) {
      this.sprayMaterial.uniforms.uTime.value = elapsed;
    }
  }
}
