import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { AssetLoader } from '../core/AssetLoader';
import type { ICollisionWorld, IRiverQuery, ITerrainQuery, IUpdatable } from '../core/types';
import { createRng, fbm2D } from '../utils/noise';
import { WORLD_SIZE } from './RiverSystem';

const DEER_SLOTS = 8;

interface WindShaderHandle {
  uTime: { value: number };
}

interface GrassChunk {
  center: THREE.Vector3;
  sphere: THREE.Sphere;
  shortMesh: THREE.InstancedMesh | null;
  shortTotal: number;
  medMesh: THREE.InstancedMesh | null;
  medTotal: number;
  tallMesh: THREE.InstancedMesh | null;
  tallTotal: number;
}

interface UnderstoryChunk {
  center: THREE.Vector3;
  sphere: THREE.Sphere;
  items: Array<{ mesh: THREE.InstancedMesh; total: number }>;
}

interface BotanicalChunk {
  center: THREE.Vector3;
  sphere: THREE.Sphere;
  items: Array<{ mesh: THREE.InstancedMesh; total: number }>;
}

interface TuftCardSpec {
  ox: number;
  oz: number;
  yaw: number;
  tilt: number;
  arch: number;
  w: number;
  h: number;
  segs: number;
  tileX: 0 | 1;
  tileY: 0 | 1;
  flipU?: boolean;
}

export class VegetationSystem implements IUpdatable {
  public readonly group = new THREE.Group();

  private readonly grassUniforms = {
    uTime: { value: 0 },
    uCameraPos: { value: new THREE.Vector3() },
    uMaxDist: { value: 80.0 },
    uSunDir: { value: new THREE.Vector3(0.68, 0.31, -0.66).normalize() },
    uWorldSize: { value: WORLD_SIZE },
    uCanopyAoMap: { value: null as THREE.Texture | null },
    uDeerPositions: {
      value: Array.from({ length: DEER_SLOTS }, () => new THREE.Vector4(9999, 0, 9999, 0)),
    },
  };
  private readonly plantUniforms: WindShaderHandle[] = [];

  private readonly grassChunks: GrassChunk[] = [];
  private readonly understoryChunks: UnderstoryChunk[] = [];
  private readonly wildflowerChunks: BotanicalChunk[] = [];
  private readonly leafLitterChunks: BotanicalChunk[] = [];

  private totalClumps = 0;
  private activeClumps = 0;
  private activeBlades = 0;

  // Reusable culling temporaries (zero per-frame allocations)
  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly lastCamPos = new THREE.Vector3(9999, 9999, 9999);
  private readonly lastCamDir = new THREE.Vector3(0, 0, 1);
  private readonly tmpCamDir = new THREE.Vector3();
  private lastQualityScale = -1;
  private lastMaxDist = -1;

  private constructor() {
    this.group.name = 'VegetationSystem';
  }

  public static async create(
    loader: AssetLoader,
    terrain: ITerrainQuery,
    river: IRiverQuery,
    collision: ICollisionWorld,
    sunDirection?: THREE.Vector3,
    canopyAoTexture?: THREE.DataTexture,
    treePlacements?: ReadonlyArray<{ x: number; z: number; species: string; scale: number }>,
  ): Promise<VegetationSystem> {
    const sys = new VegetationSystem();
    if (sunDirection) {
      sys.grassUniforms.uSunDir.value.copy(sunDirection).normalize();
    }
    if (canopyAoTexture) {
      sys.grassUniforms.uCanopyAoMap.value = canopyAoTexture;
    } else {
      const white = new Uint8Array([255, 255, 255, 255]);
      const fallbackTex = new THREE.DataTexture(white, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
      fallbackTex.needsUpdate = true;
      sys.grassUniforms.uCanopyAoMap.value = fallbackTex;
    }

    sys.buildGrassField(terrain, collision);
    sys.buildRiverReeds(terrain, river);
    await sys.buildPolyHavenUnderstory(loader, terrain);
    sys.buildMeadowWildflowers(terrain, collision);
    if (treePlacements && treePlacements.length > 0) {
      sys.buildFallenLeafLitter(terrain, treePlacements);
    }
    return sys;
  }

  private bleedTransparentRgb(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    fallback: [number, number, number],
  ): void {
    const img = ctx.getImageData(0, 0, width, height);
    const d = img.data;
    let src = new Uint8ClampedArray(d);

    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          if (src[i + 3] > 0) continue;

          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let count = 0;
          if (x > 0) {
            const ni = i - 4;
            if (src[ni + 3] >= 24) {
              rSum += src[ni];
              gSum += src[ni + 1];
              bSum += src[ni + 2];
              count++;
            }
          }
          if (x + 1 < width) {
            const ni = i + 4;
            if (src[ni + 3] >= 24) {
              rSum += src[ni];
              gSum += src[ni + 1];
              bSum += src[ni + 2];
              count++;
            }
          }
          if (y > 0) {
            const ni = i - width * 4;
            if (src[ni + 3] >= 24) {
              rSum += src[ni];
              gSum += src[ni + 1];
              bSum += src[ni + 2];
              count++;
            }
          }
          if (y + 1 < height) {
            const ni = i + width * 4;
            if (src[ni + 3] >= 24) {
              rSum += src[ni];
              gSum += src[ni + 1];
              bSum += src[ni + 2];
              count++;
            }
          }

          if (count > 0) {
            d[i] = Math.round(rSum / count);
            d[i + 1] = Math.round(gSum / count);
            d[i + 2] = Math.round(bSum / count);
            d[i + 3] = 0;
          }
        }
      }
      if (pass === 0) {
        src = new Uint8ClampedArray(d);
      }
    }

    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0 && d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 0) {
        d[i] = fallback[0];
        d[i + 1] = fallback[1];
        d[i + 2] = fallback[2];
      }
    }

    ctx.putImageData(img, 0, 0);
  }

  private createGrassTuftAtlas(): THREE.CanvasTexture {
    const size = 1024;
    const half = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    const rng = createRng(88421);

    const drawBlade = (
      bx: number,
      by: number,
      cx: number,
      cy: number,
      tx: number,
      ty: number,
      wBase: number,
      wTip: number,
      colRoot: string,
      colMid: string,
      colTip: string,
      midribAlpha: number,
    ) => {
      const steps = 10;
      const leftPts: Array<[number, number]> = [];
      const rightPts: Array<[number, number]> = [];
      const centerPts: Array<[number, number]> = [];

      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const mt = 1 - t;
        const px = mt * mt * bx + 2 * mt * t * cx + t * t * tx;
        const py = mt * mt * by + 2 * mt * t * cy + t * t * ty;

        // Quadratic Bezier tangent
        const dxdt = 2 * mt * (cx - bx) + 2 * t * (tx - cx);
        const dydt = 2 * mt * (cy - by) + 2 * t * (ty - cy);
        const len = Math.hypot(dxdt, dydt) || 1;
        const nx = -dydt / len;
        const ny = dxdt / len;

        const hw = (wBase * Math.pow(1 - t, 0.78) + wTip * t) * 0.5;
        leftPts.push([px + nx * hw, py + ny * hw]);
        rightPts.push([px - nx * hw, py - ny * hw]);
        centerPts.push([px, py]);
      }

      const grad = ctx.createLinearGradient(bx, by, tx, ty);
      grad.addColorStop(0.0, colRoot);
      grad.addColorStop(0.45, colMid);
      grad.addColorStop(1.0, colTip);

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(leftPts[0][0], leftPts[0][1]);
      for (let i = 1; i <= steps; i++) {
        ctx.lineTo(leftPts[i][0], leftPts[i][1]);
      }
      for (let i = steps; i >= 0; i--) {
        ctx.lineTo(rightPts[i][0], rightPts[i][1]);
      }
      ctx.closePath();
      ctx.fill();

      if (midribAlpha > 0.01) {
        ctx.strokeStyle = `rgba(235, 242, 190, ${midribAlpha.toFixed(3)})`;
        ctx.lineWidth = 1.2;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(centerPts[2][0], centerPts[2][1]);
        for (let i = 3; i <= steps - 1; i++) {
          ctx.lineTo(centerPts[i][0], centerPts[i][1]);
        }
        ctx.stroke();
      }
    };

    const drawClover = (cx: number, cy: number, r: number, rot: number) => {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rot);
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI * 2;
        ctx.save();
        ctx.rotate(a);
        ctx.fillStyle = k === 1 ? '#68913d' : '#5f8538';
        ctx.beginPath();
        ctx.ellipse(r * 0.72, 0, r * 0.68, r * 0.50, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(205, 224, 155, 0.42)';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(r * 0.42, -r * 0.22);
        ctx.quadraticCurveTo(r * 0.65, 0, r * 0.42, r * 0.22);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    };

    const drawSeedPanicle = (bx: number, by: number, tx: number, ty: number, curveX: number, seedColA: string, seedColB: string) => {
      const cx = (bx + tx) * 0.5 + curveX;
      const cy = (by + ty) * 0.5 - 12;
      drawBlade(bx, by, cx, cy, tx, ty, 3.2, 1.0, '#5a6b2d', '#7c8f3e', '#bfa856', 0.08);
      const spikeCount = 10 + Math.floor(rng() * 5);
      for (let s = 0; s < spikeCount; s++) {
        const t = 0.62 + (s / (spikeCount - 1)) * 0.36;
        const mt = 1 - t;
        const px = mt * mt * bx + 2 * mt * t * cx + t * t * tx;
        const py = mt * mt * by + 2 * mt * t * cy + t * t * ty;
        const side = s % 2 === 0 ? -1 : 1;
        ctx.fillStyle = s > spikeCount * 0.55 ? seedColA : seedColB;
        ctx.beginPath();
        ctx.ellipse(px + side * (2.5 + rng() * 2.5), py, 2.5, 1.15, side * (0.45 + rng() * 0.3), 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const greenRoots = ['#294316', '#33501c', '#2d4918', '#385820'];
    const greenMids = ['#497324', '#55822b', '#416920', '#608f32', '#4f7b27'];
    const greenTips = ['#7da83c', '#8eb846', '#719b34', '#98be4e'];
    const strawRoots = ['#6c5828', '#78622e'];
    const strawMids = ['#b59746', '#bf9f4d', '#a98d40'];
    const strawTips = ['#dac26c', '#e2cc7c', '#ceb45f'];

    const pick = <T>(arr: T[]): T => arr[Math.floor(rng() * arr.length)];

    // Tile (0,0): Dense Low Meadow Cushion, Mossy Thatch & Clover (x: 0..512, y: 0..512)
    {
      const ox = 0;
      const oy = 0;
      // Plush mossy root thatch & splayed basal shoots (36 overlapping fanning shoots + 5 short straw fragments)
      for (let i = 0; i < 36; i++) {
        const bx = ox + 36 + (i / 35) * 440 + (rng() - 0.5) * 14;
        const by = oy + 502 - rng() * 14;
        const spreadDir = (bx - (ox + 256)) / 185;
        const h = 80 + rng() * 115;
        const tx = THREE.MathUtils.clamp(bx + spreadDir * (64 + rng() * 72) + (rng() - 0.5) * 34, ox + 12, ox + 500);
        const ty = oy + 502 - h * (0.62 + rng() * 0.34);
        const cx = (bx + tx) * 0.5 + spreadDir * 14;
        const cy = by - h * 0.60;
        drawBlade(bx, by, cx, cy, tx, ty, 6.0 + rng() * 2.6, 1.5, pick(greenRoots), pick(greenMids), '#6d9634', 0.14);
      }
      for (let i = 0; i < 5; i++) {
        const bx = ox + 76 + rng() * 360;
        const by = oy + 500 - rng() * 10;
        const tx = THREE.MathUtils.clamp(bx + (rng() - 0.5) * 110, ox + 20, ox + 492);
        const ty = oy + 410 + rng() * 52;
        drawBlade(bx, by, (bx + tx) * 0.5, by - 45, tx, ty, 4.6 + rng() * 1.4, 1.3, pick(strawRoots), pick(strawMids), pick(strawTips), 0.08);
      }
      // Radiating cushion of 44 slender curved blades (-76..+76 deg)
      for (let i = 0; i < 44; i++) {
        const frac = i / 43;
        const ang = THREE.MathUtils.lerp(-1.32, 1.32, frac) + (rng() - 0.5) * 0.14;
        const bx = ox + 96 + frac * 320 + (rng() - 0.5) * 20;
        const by = oy + 502 - rng() * 8;
        const len = 175 + rng() * 245;
        const tx = THREE.MathUtils.clamp(bx + Math.sin(ang) * len * 0.92, ox + 12, ox + 500);
        const ty = THREE.MathUtils.clamp(by - Math.cos(ang * 0.72) * len, oy + 72, oy + 365);
        const cx = THREE.MathUtils.lerp(bx, tx, 0.42) + Math.sin(ang) * 18;
        const cy = THREE.MathUtils.lerp(by, ty, 0.58) - 18;
        drawBlade(bx, by, cx, cy, tx, ty, 4.8 + rng() * 3.0, 1.35 + rng() * 0.55, pick(greenRoots), pick(greenMids), pick(greenTips), 0.18);
      }
      // 7 dry golden-straw wisps
      for (let i = 0; i < 7; i++) {
        const bx = ox + 110 + rng() * 292;
        const by = oy + 500 - rng() * 6;
        const ang = ((bx - ox - 256) / 160) * 0.95 + (rng() - 0.5) * 0.45;
        const len = 180 + rng() * 190;
        const tx = THREE.MathUtils.clamp(bx + Math.sin(ang) * len, ox + 18, ox + 494);
        const ty = THREE.MathUtils.clamp(by - Math.cos(ang * 0.7) * len, oy + 100, oy + 340);
        drawBlade(bx, by, (bx + tx) * 0.5 + Math.sin(ang) * 16, (by + ty) * 0.5 - 14, tx, ty, 4.2 + rng() * 1.8, 1.25, pick(strawRoots), pick(strawMids), pick(strawTips), 0.1);
      }
      // 6 small 3-leaf woodland clover clusters nestled low
      for (let i = 0; i < 6; i++) {
        const cx = ox + 75 + (i / 5) * 362 + (rng() - 0.5) * 28;
        const cy = oy + 350 + rng() * 96;
        drawBlade(cx + (rng() - 0.5) * 18, oy + 498, cx, cy + 45, cx, cy, 3.0, 1.5, '#33501c', '#456f25', '#4f7b27', 0);
        drawClover(cx, cy, 13 + rng() * 5, rng() * Math.PI * 2);
      }
    }

    // Tile (1,0): Lush Medium Woodland Fescue (x: 512..1024, y: 0..512)
    {
      const ox = half;
      const oy = 0;
      for (let i = 0; i < 20; i++) {
        const bx = ox + 64 + (i / 19) * 384 + (rng() - 0.5) * 14;
        const by = oy + 502 - rng() * 10;
        const spread = (bx - (ox + 256)) / 160;
        const tx = THREE.MathUtils.clamp(bx + spread * (64 + rng() * 54), ox + 14, ox + 498);
        const ty = oy + 335 + rng() * 82;
        drawBlade(bx, by, (bx + tx) * 0.5, by - 60, tx, ty, 5.4 + rng() * 2.4, 1.4, pick(greenRoots), pick(greenMids), '#709a35', 0.14);
      }
      for (let i = 0; i < 40; i++) {
        const frac = i / 39;
        const bx = ox + 114 + frac * 284 + (rng() - 0.5) * 18;
        const by = oy + 502 - rng() * 6;
        const archDir = (frac - 0.5) * 2.1 + (rng() - 0.5) * 0.48;
        const topY = oy + 26 + rng() * 180;
        const tx = THREE.MathUtils.clamp(bx + archDir * (95 + rng() * 105), ox + 14, ox + 498);
        const cx = THREE.MathUtils.lerp(bx, tx, 0.35);
        const cy = THREE.MathUtils.lerp(by, topY, 0.62) - 24;
        drawBlade(bx, by, cx, cy, tx, topY, 4.6 + rng() * 3.0, 1.3 + rng() * 0.5, pick(greenRoots), pick(greenMids), pick(greenTips), 0.18);
      }
      for (let i = 0; i < 6; i++) {
        const bx = ox + 135 + rng() * 242;
        const by = oy + 500 - rng() * 6;
        const archDir = ((bx - ox - 256) / 140) + (rng() - 0.5) * 0.6;
        const topY = oy + 54 + rng() * 165;
        const tx = THREE.MathUtils.clamp(bx + archDir * (85 + rng() * 90), ox + 18, ox + 494);
        drawBlade(bx, by, THREE.MathUtils.lerp(bx, tx, 0.38), THREE.MathUtils.lerp(by, topY, 0.62) - 20, tx, topY, 4.2 + rng() * 1.6, 1.25, pick(strawRoots), pick(strawMids), pick(strawTips), 0.1);
      }
    }

    // Tile (0,1): Sunlit Meadow Ryegrass with Delicate Fine Seed-Plumes (x: 0..512, y: 512..1024)
    {
      const ox = 0;
      const oy = half;
      for (let i = 0; i < 18; i++) {
        const bx = ox + 68 + (i / 17) * 376 + (rng() - 0.5) * 14;
        const by = oy + 502 - rng() * 10;
        const spread = (bx - (ox + 256)) / 160;
        const tx = THREE.MathUtils.clamp(bx + spread * (60 + rng() * 55), ox + 14, ox + 498);
        const ty = oy + 345 + rng() * 75;
        drawBlade(bx, by, (bx + tx) * 0.5, by - 55, tx, ty, 5.2 + rng() * 2.0, 1.4, pick(greenRoots), pick(greenMids), '#76a039', 0.12);
      }
      for (let i = 0; i < 34; i++) {
        const frac = i / 33;
        const bx = ox + 114 + frac * 284 + (rng() - 0.5) * 18;
        const by = oy + 502 - rng() * 6;
        const archDir = (frac - 0.5) * 2.0 + (rng() - 0.5) * 0.5;
        const topY = oy + 62 + rng() * 185;
        const tx = THREE.MathUtils.clamp(bx + archDir * (88 + rng() * 96), ox + 14, ox + 498);
        const cx = THREE.MathUtils.lerp(bx, tx, 0.36);
        const cy = THREE.MathUtils.lerp(by, topY, 0.6) - 20;
        drawBlade(bx, by, cx, cy, tx, topY, 4.2 + rng() * 2.6, 1.25 + rng() * 0.45, pick(greenRoots), pick(greenMids), pick(greenTips), 0.16);
      }
      for (let i = 0; i < 6; i++) {
        const bx = ox + 132 + rng() * 248;
        const by = oy + 500 - rng() * 6;
        const archDir = ((bx - ox - 256) / 145) + (rng() - 0.5) * 0.55;
        const topY = oy + 76 + rng() * 165;
        const tx = THREE.MathUtils.clamp(bx + archDir * (82 + rng() * 88), ox + 18, ox + 494);
        drawBlade(bx, by, THREE.MathUtils.lerp(bx, tx, 0.38), THREE.MathUtils.lerp(by, topY, 0.62) - 16, tx, topY, 4.0 + rng() * 1.5, 1.2, pick(strawRoots), pick(strawMids), pick(strawTips), 0.08);
      }
      for (let i = 0; i < 5; i++) {
        const bx = ox + 152 + (i / 4) * 208 + (rng() - 0.5) * 18;
        const by = oy + 500;
        const tx = THREE.MathUtils.clamp(bx + (i - 2) * 38 + (rng() - 0.5) * 26, ox + 44, ox + 468);
        const ty = oy + 28 + rng() * 120;
        drawSeedPanicle(bx, by, tx, ty, (i - 2) * 16, '#dfcc84', '#c8b366');
      }
    }

    // Tile (1,1): Tall Riverbank & Clearing Arching Sedge (x: 512..1024, y: 512..1024)
    {
      const ox = half;
      const oy = half;
      for (let i = 0; i < 18; i++) {
        const bx = ox + 80 + (i / 17) * 352 + (rng() - 0.5) * 14;
        const by = oy + 502 - rng() * 10;
        const spread = (bx - (ox + 256)) / 155;
        const tx = THREE.MathUtils.clamp(bx + spread * (60 + rng() * 52), ox + 14, ox + 498);
        const ty = oy + 325 + rng() * 85;
        drawBlade(bx, by, (bx + tx) * 0.5, by - 65, tx, ty, 5.4 + rng() * 2.4, 1.4, pick(greenRoots), pick(greenMids), '#719c35', 0.14);
      }
      for (let i = 0; i < 32; i++) {
        const frac = i / 31;
        const bx = ox + 124 + frac * 264 + (rng() - 0.5) * 16;
        const by = oy + 502 - rng() * 6;
        const archDir = (frac - 0.5) * 2.1 + (rng() - 0.5) * 0.45;
        const topY = oy + 16 + rng() * 162;
        const tx = THREE.MathUtils.clamp(bx + archDir * (105 + rng() * 110), ox + 14, ox + 498);
        const cx = THREE.MathUtils.lerp(bx, tx, 0.30);
        const cy = THREE.MathUtils.lerp(by, topY, 0.70) - 34;
        drawBlade(bx, by, cx, cy, tx, topY, 4.8 + rng() * 3.0, 1.3 + rng() * 0.5, pick(greenRoots), pick(greenMids), pick(greenTips), 0.18);
      }
      for (let i = 0; i < 6; i++) {
        const bx = ox + 145 + rng() * 222;
        const by = oy + 500 - rng() * 6;
        const archDir = ((bx - ox - 256) / 135) + (rng() - 0.5) * 0.55;
        const topY = oy + 28 + rng() * 155;
        const tx = THREE.MathUtils.clamp(bx + archDir * (98 + rng() * 98), ox + 18, ox + 494);
        drawBlade(bx, by, THREE.MathUtils.lerp(bx, tx, 0.32), THREE.MathUtils.lerp(by, topY, 0.68) - 28, tx, topY, 4.4 + rng() * 1.7, 1.25, pick(strawRoots), pick(strawMids), pick(strawTips), 0.1);
      }
      for (let i = 0; i < 6; i++) {
        const bx = ox + 150 + (i / 5) * 212 + (rng() - 0.5) * 16;
        const by = oy + 500;
        const tx = THREE.MathUtils.clamp(bx + (i - 2.5) * 34 + (rng() - 0.5) * 24, ox + 40, ox + 472);
        const ty = oy + 16 + rng() * 112;
        drawSeedPanicle(bx, by, tx, ty, (i - 2.5) * 18, '#e5d38c', '#ceb768');
      }
    }

    this.bleedTransparentRgb(ctx, size, size, [58, 88, 32]);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  }

  private buildTuftClumpGeometry(cards: TuftCardSpec[]): THREE.BufferGeometry {
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const bladeFracs: number[] = [];
    const indices: number[] = [];

    for (const c of cards) {
      const baseVert = positions.length / 3;
      const cosY = Math.cos(c.yaw);
      const sinY = Math.sin(c.yaw);

      const uMin = c.tileX * 0.5 + 0.012;
      const uMax = (c.tileX + 1) * 0.5 - 0.012;
      const uL = c.flipU ? uMax : uMin;
      const uR = c.flipU ? uMin : uMax;

      const glRow = 1 - c.tileY;
      const v0 = glRow * 0.5 + 0.012;
      const v1 = (glRow + 1) * 0.5 - 0.012;

      for (let i = 0; i <= c.segs; i++) {
        const t = i / c.segs;
        const lz = t * Math.sin(c.tilt) * c.h + t * t * c.arch;
        const ly = t * Math.cos(c.tilt) * c.h - t * t * c.arch * 0.18;
        const lx0 = -c.w * 0.5;
        const lx1 = c.w * 0.5;

        const wx0 = c.ox + lx0 * cosY + lz * sinY;
        const wz0 = c.oz - lx0 * sinY + lz * cosY;
        const wx1 = c.ox + lx1 * cosY + lz * sinY;
        const wz1 = c.oz - lx1 * sinY + lz * cosY;

        const ny = 0.88 + t * 0.28;
        const n0Len = Math.hypot(wx0 * 0.65, ny, wz0 * 0.65) || 1;
        const n1Len = Math.hypot(wx1 * 0.65, ny, wz1 * 0.65) || 1;

        positions.push(wx0, ly, wz0, wx1, ly, wz1);
        normals.push(
          (wx0 * 0.65) / n0Len,
          ny / n0Len,
          (wz0 * 0.65) / n0Len,
          (wx1 * 0.65) / n1Len,
          ny / n1Len,
          (wz1 * 0.65) / n1Len,
        );
        const vCoord = THREE.MathUtils.lerp(v0, v1, t);
        uvs.push(uL, vCoord, uR, vCoord);
        bladeFracs.push(t, t);
      }

      for (let i = 0; i < c.segs; i++) {
        const b0 = baseVert + i * 2;
        const b1 = b0 + 1;
        const t0 = b0 + 2;
        const t1 = b0 + 3;
        indices.push(b0, b1, t0, b1, t1, t0);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('aBladeFrac', new THREE.Float32BufferAttribute(bladeFracs, 1));
    geo.setIndex(indices);
    return geo;
  }

  private buildLayerGeometries(): {
    shortGeo: THREE.BufferGeometry;
    medGeo: THREE.BufferGeometry;
    tallGeo: THREE.BufferGeometry;
  } {
    // Layer 1: Low Meadow Cushion Rosette (3 splayed arched cards + 1 low ground-hugger crown cushion = 14 tris)
    const shortCards: TuftCardSpec[] = [0, 2.094, 4.189].map((yaw, idx) => ({
      ox: Math.sin(yaw) * 0.045,
      oz: Math.cos(yaw) * 0.045,
      yaw,
      tilt: 0.38,
      arch: 0.11,
      w: 0.68,
      h: 0.34,
      segs: 2,
      tileX: 0,
      tileY: 0,
      flipU: idx === 1,
    }));
    shortCards.push({
      ox: 0,
      oz: 0,
      yaw: 1.05,
      tilt: 0.88,
      arch: 0.04,
      w: 0.64,
      h: 0.27,
      segs: 1,
      tileX: 0,
      tileY: 0,
      flipU: false,
    });

    // Layer 2: Woodland Fescue & Airy Meadow Ryegrass (3 arched cards = 12 tris)
    const medCards: TuftCardSpec[] = [
      {
        ox: Math.sin(0.31) * 0.04,
        oz: Math.cos(0.31) * 0.04,
        yaw: 0.31,
        tilt: 0.18,
        arch: 0.15,
        w: 0.62,
        h: 0.49,
        segs: 2,
        tileX: 1,
        tileY: 0,
        flipU: false,
      },
      {
        ox: Math.sin(2.40) * 0.04,
        oz: Math.cos(2.40) * 0.04,
        yaw: 2.40,
        tilt: 0.18,
        arch: 0.15,
        w: 0.62,
        h: 0.49,
        segs: 2,
        tileX: 0,
        tileY: 1,
        flipU: false,
      },
      {
        ox: Math.sin(4.50) * 0.04,
        oz: Math.cos(4.50) * 0.04,
        yaw: 4.50,
        tilt: 0.18,
        arch: 0.15,
        w: 0.62,
        h: 0.49,
        segs: 2,
        tileX: 1,
        tileY: 0,
        flipU: true,
      },
    ];

    // Layer 3: Tall Riverbank & Clearing Wild Sedge (3 tall cascading cards = 18 tris)
    const tallCards: TuftCardSpec[] = [0.55, 2.64, 4.74].map((yaw, idx) => ({
      ox: Math.sin(yaw) * 0.045,
      oz: Math.cos(yaw) * 0.045,
      yaw,
      tilt: 0.14,
      arch: 0.26,
      w: 0.62,
      h: 0.82,
      segs: 3,
      tileX: 1,
      tileY: 1,
      flipU: idx === 1,
    }));

    return {
      shortGeo: this.buildTuftClumpGeometry(shortCards),
      medGeo: this.buildTuftClumpGeometry(medCards),
      tallGeo: this.buildTuftClumpGeometry(tallCards),
    };
  }

  private injectBotanicalShader(
    mat: THREE.MeshStandardMaterial,
    options: { isGrassTuft: boolean; isCardAtlas: boolean; cacheKey: string },
  ): void {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.grassUniforms.uTime;
      shader.uniforms.uCameraPos = this.grassUniforms.uCameraPos;
      shader.uniforms.uMaxDist = this.grassUniforms.uMaxDist;
      shader.uniforms.uSunDir = this.grassUniforms.uSunDir;
      shader.uniforms.uWorldSize = this.grassUniforms.uWorldSize;
      shader.uniforms.uCanopyAoMap = this.grassUniforms.uCanopyAoMap;
      shader.uniforms.uDeerPositions = this.grassUniforms.uDeerPositions;

      shader.vertexShader =
        `
        ${options.isGrassTuft ? 'attribute float aBladeFrac;' : ''}
        uniform float uTime;
        uniform vec3 uCameraPos;
        uniform float uMaxDist;
        uniform float uWorldSize;
        uniform sampler2D uCanopyAoMap;
        uniform vec4 uDeerPositions[${DEER_SLOTS}];
        varying float vBladeFrac;
        varying float vSunBacklight;
        varying vec2 vBladeUv;
        varying float vGrassCanopyAo;
        varying vec3 vGrassWorldPos;
        varying float vGrassCamDist;
        ` + shader.vertexShader;

      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        ${options.isGrassTuft ? 'vBladeFrac = clamp(aBladeFrac, 0.0, 1.0);' : 'vBladeFrac = clamp(position.y * 2.4, 0.0, 1.0);'}
        vBladeUv = uv;
        vec4 instOrigin = vec4(0.0, 0.0, 0.0, 1.0);
        #ifdef USE_INSTANCING
          instOrigin = instanceMatrix * instOrigin;
        #endif
        vec4 grassBaseW = modelMatrix * instOrigin;
        vec2 aoUv = clamp((grassBaseW.xz + uWorldSize * 0.5) / uWorldSize, 0.0, 1.0);
        vGrassCanopyAo = texture2D(uCanopyAoMap, aoUv).r;

        float camDist = length(instOrigin.xz - uCameraPos.xz);
        vGrassCamDist = camDist;
        // Smooth height shrink near max LOD distance to eliminate visible popping
        float fadeMax = ${options.isCardAtlas ? 'min(uMaxDist, 46.0)' : 'uMaxDist'};
        float distFade = 1.0 - smoothstep(fadeMax - 12.0, fadeMax, camDist);
        transformed *= distFade;

        // Damper wind motion in the distance for stability & cheaper visual noise
        float windLod = 1.0 - smoothstep(24.0, 68.0, camDist);
        float windWave = sin(uTime * 1.85 + instOrigin.x * 0.21 + instOrigin.z * 0.16) * 0.65
                       + sin(uTime * 3.15 + instOrigin.x * 0.52 - instOrigin.z * 0.40) * 0.35;
        float bendAmt = vBladeFrac * vBladeFrac * windLod * distFade;
        transformed.x += windWave * ${options.isCardAtlas ? '0.12' : '0.14'} * bendAmt;
        transformed.z += windWave * ${options.isCardAtlas ? '0.08' : '0.09'} * bendAmt;

        // Wildlife trampling response (active within near range)
        if (camDist < 55.0) {
          for (int i = 0; i < ${DEER_SLOTS}; i++) {
            vec4 dp = uDeerPositions[i];
            if (dp.w > 0.01) {
              vec2 delta = instOrigin.xz - dp.xz;
              float distSq = dot(delta, delta);
              float rad = dp.w;
              if (distSq < rad * rad) {
                float dist = sqrt(max(distSq, 0.0001));
                float push = (1.0 - dist / rad) * vBladeFrac * vBladeFrac;
                vec2 pushDir = delta / dist;
                transformed.y -= push * 0.24;
                transformed.x += pushDir.x * push * 0.22;
                transformed.z += pushDir.y * push * 0.22;
              }
            }
          }
        }
        vec4 finalGrassWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          finalGrassWp = instanceMatrix * finalGrassWp;
        #endif
        vGrassWorldPos = (modelMatrix * finalGrassWp).xyz;
        vSunBacklight = clamp(windWave * 0.5 + 0.5, 0.0, 1.0);
        `,
      );

      shader.fragmentShader =
        `
        uniform vec3 uSunDir;
        varying float vBladeFrac;
        varying float vSunBacklight;
        varying vec2 vBladeUv;
        varying float vGrassCanopyAo;
        varying vec3 vGrassWorldPos;
        varying float vGrassCamDist;
        ` + shader.fragmentShader;

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
        #include <map_fragment>
        #ifdef USE_MAP
          diffuseColor.a *= mix(1.0, 1.55, smoothstep(6.0, 40.0, vGrassCamDist));
        #endif
        ${
          options.isCardAtlas
            ? `
        float rootAo = mix(0.52, 1.05, smoothstep(0.0, 0.68, vBladeFrac));
        diffuseColor.rgb *= rootAo;
        `
            : `
        float rootAo = mix(0.48, 1.04, smoothstep(0.0, 0.48, vBladeFrac));
        vec3 tipWarmth = mix(vec3(0.92, 0.98, 0.88), vec3(1.06, 1.05, 0.80), vBladeFrac);
        diffuseColor.rgb *= rootAo * tipWarmth;
        `
        }
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_begin>',
        `
        #include <normal_fragment_begin>
        normal = normalize( vNormal );
        nonPerturbedNormal = normal;
        `,
      );

      if (options.isGrassTuft) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <roughnessmap_fragment>',
          `
          float roughnessFactor = mix(0.88, 0.52, vBladeFrac);
          `,
        );
      }

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_fragment_end>',
        `
        #include <lights_fragment_end>
        reflectedLight.indirectDiffuse *= vGrassCanopyAo;
        reflectedLight.directDiffuse *= mix(0.58, 1.06, vGrassCanopyAo);
        vec3 gV = normalize(cameraPosition - vGrassWorldPos);
        float gBack = pow(clamp(dot(-gV, uSunDir), 0.0, 1.0), 3.0);
        reflectedLight.directDiffuse += diffuseColor.rgb * vec3(0.88, 0.90, 0.28) * (gBack * 0.42 + 0.10 * vSunBacklight) * vBladeFrac * vGrassCanopyAo;
        `,
      );
    };

    mat.customProgramCacheKey = () => options.cacheKey;
  }

  private createGrassMaterial(): THREE.MeshStandardMaterial {
    const tuftAtlas = this.createGrassTuftAtlas();
    const mat = new THREE.MeshStandardMaterial({
      map: tuftAtlas,
      color: new THREE.Color(0xffffff),
      alphaTest: 0.28,
      transparent: false,
      depthWrite: true,
      roughness: 0.78,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    this.injectBotanicalShader(mat, { isGrassTuft: true, isCardAtlas: false, cacheKey: 'grass-tuft-atlas-v5' });
    return mat;
  }

  private buildGrassField(terrain: ITerrainQuery, collision: ICollisionWorld): void {
    const { shortGeo, medGeo, tallGeo } = this.buildLayerGeometries();
    const grassMat = this.createGrassMaterial();

    const gridCols = 5;
    const halfExtent = 84;
    const cellSpan = (halfExtent * 2) / gridCols;

    interface ChunkAccum {
      short: Array<{ mat: THREE.Matrix4; col: THREE.Color }>;
      med: Array<{ mat: THREE.Matrix4; col: THREE.Color }>;
      tall: Array<{ mat: THREE.Matrix4; col: THREE.Color }>;
      minY: number;
      maxY: number;
    }

    const buckets: ChunkAccum[] = Array.from({ length: gridCols * gridCols }, () => ({
      short: [],
      med: [],
      tall: [],
      minY: Infinity,
      maxY: -Infinity,
    }));

    const rng = createRng(77412);
    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    const tmpEuler = new THREE.Euler();
    const tmpScale = new THREE.Vector3();
    const tmpCol = new THREE.Color();
    const normal = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const qAlign = new THREE.Quaternion();
    const qYaw = new THREE.Quaternion();

    // Stratified jittered grid across [-82..+82]^2 for dense continuous coverage without grid repetition
    const step = 0.48; // Balanced spacing for dense overlapping coverage and smooth GPU frame rate
    for (let gx = -82; gx <= 82; gx += step) {
      for (let gz = -82; gz <= 82; gz += step) {
        const x = gx + (rng() - 0.5) * step * 1.15;
        const z = gz + (rng() - 0.5) * step * 1.15;
        const radFromCenter = Math.hypot(x, z);
        if (radFromCenter > 83) continue;

        const bankDist = terrain.getRiverDistanceAt(x, z);
        if (bankDist < 0.22) continue;

        const y = terrain.getHeightAt(x, z);
        if (y < 0.05) continue;

        const slope = terrain.getSlopeAt(x, z);
        if (slope > 0.36) continue;

        // Spatial density functions (clearing boost + natural patchy woodland variation)
        const patchMacro = fbm2D(x * 0.045 + 3.1, z * 0.045 - 4.7, 2);
        const patchMicro = fbm2D(x * 0.14 - 1.9, z * 0.14 + 2.3, 2);
        const meadowBoost = 1.0 - THREE.MathUtils.smoothstep(Math.hypot(x - 4, z - 12), 16, 48);
        const riverBankBoost = 1.0 - THREE.MathUtils.smoothstep(bankDist, 1.0, 9.0);
        const steepFade = 1.0 - THREE.MathUtils.smoothstep(slope, 0.22, 0.36);

        // Reduce density subtly around tree trunks & mossy rocks
        let obsFactor = 1.0;
        const nearby = collision.queryNearby(x, z, 2.2);
        for (let k = 0; k < nearby.length; k++) {
          const c = nearby[k];
          if (c.kind === 'circle') {
            const d = Math.hypot(x - c.x, z - c.z);
            const clearRad = c.radius + (c.tag === 'tree' ? 0.95 : 0.6);
            if (d < c.radius + 0.12) {
              obsFactor = 0.0;
              break;
            } else if (d < clearRad) {
              obsFactor = Math.min(obsFactor, (d - c.radius) / (clearRad - c.radius));
            }
          }
        }
        if (obsFactor < 0.12) continue;

        const baseProb = THREE.MathUtils.clamp(
          (0.68 + patchMacro * 0.26 + patchMicro * 0.16 + meadowBoost * 0.24) * steepFade * obsFactor,
          0.0,
          0.98,
        );
        if (rng() > baseProb) continue;

        const colIdx = THREE.MathUtils.clamp(Math.floor((x + halfExtent) / cellSpan), 0, gridCols - 1);
        const rowIdx = THREE.MathUtils.clamp(Math.floor((z + halfExtent) / cellSpan), 0, gridCols - 1);
        const bucket = buckets[rowIdx * gridCols + colIdx];

        if (y < bucket.minY) bucket.minY = y;
        if (y > bucket.maxY) bucket.maxY = y;

        terrain.getNormalAt(x, z, normal);
        qAlign.setFromUnitVectors(up, normal.lerp(up, 0.72).normalize());
        qYaw.setFromAxisAngle(up, rng() * Math.PI * 2);
        tmpQuat.multiplyQuaternions(qAlign, qYaw);

        const hueBase = 0.228 + patchMacro * 0.032 + (rng() - 0.5) * 0.04;
        const satBase = 0.16 + rng() * 0.18;
        const lightBase = 0.72 + (1.0 - obsFactor) * -0.07 + rng() * 0.16;

        // Layer 1: Short dense ground cover (primary carpet layer)
        if (rng() < 0.80) {
          const sY = (0.78 + rng() * 0.48) * (0.75 + obsFactor * 0.25);
          const sXZ = 0.86 + rng() * 0.44;
          tmpEuler.set((rng() - 0.5) * 0.14, rng() * Math.PI * 2, (rng() - 0.5) * 0.14);
          qYaw.setFromEuler(tmpEuler);
          tmpQuat.multiplyQuaternions(qAlign, qYaw);
          tmpPos.set(x, y - 0.035, z);
          tmpScale.set(sXZ, sY, sXZ);
          tmpCol.setHSL(hueBase, satBase, Math.min(0.98, lightBase * 0.94));
          bucket.short.push({ mat: new THREE.Matrix4().compose(tmpPos, tmpQuat, tmpScale), col: tmpCol.clone() });
          this.totalClumps++;
        }

        // Layer 2: Medium meadow & woodland grass
        const medProb = 0.42 + meadowBoost * 0.28 + riverBankBoost * 0.15 + patchMicro * 0.15;
        if (rng() < medProb * obsFactor) {
          const mx = x + (rng() - 0.5) * 0.25;
          const mz = z + (rng() - 0.5) * 0.25;
          const sY = 0.76 + rng() * 0.54;
          const sXZ = 0.82 + rng() * 0.40;
          tmpPos.set(mx, y - 0.03, mz);
          tmpScale.set(sXZ, sY, sXZ);
          tmpCol.setHSL(hueBase + 0.008, satBase + 0.02, Math.min(0.98, lightBase * 1.0));
          bucket.med.push({ mat: new THREE.Matrix4().compose(tmpPos, tmpQuat, tmpScale), col: tmpCol.clone() });
          this.totalClumps++;
        }

        // Layer 3: Tall grass clusters in clearings & riverbanks
        const tallProb = (0.08 + meadowBoost * 0.16 + riverBankBoost * 0.22) * smoothstepNoise(patchMacro);
        if (rng() < tallProb * obsFactor) {
          const tx = x + (rng() - 0.5) * 0.28;
          const tz = z + (rng() - 0.5) * 0.28;
          const sY = 0.76 + rng() * 0.52;
          const sXZ = 0.80 + rng() * 0.40;
          tmpPos.set(tx, y - 0.03, tz);
          tmpScale.set(sXZ, sY, sXZ);
          tmpCol.setHSL(hueBase - 0.01, satBase + 0.02, Math.min(0.98, lightBase * 1.04));
          bucket.tall.push({ mat: new THREE.Matrix4().compose(tmpPos, tmpQuat, tmpScale), col: tmpCol.clone() });
          this.totalClumps++;
        }
      }
    }

    const shuffle = <T>(arr: T[]) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
    };

    const buildMesh = (geo: THREE.BufferGeometry, items: Array<{ mat: THREE.Matrix4; col: THREE.Color }>, cx: number, cy: number, cz: number, rad: number) => {
      if (items.length === 0) return null;
      shuffle(items);
      const im = new THREE.InstancedMesh(geo, grassMat, items.length);
      im.castShadow = false;
      im.receiveShadow = true;
      for (let i = 0; i < items.length; i++) {
        im.setMatrixAt(i, items[i].mat);
        im.setColorAt(i, items[i].col);
      }
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      im.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), rad);
      im.frustumCulled = false; // managed explicitly per-chunk in updateLOD
      this.group.add(im);
      return im;
    };

    for (let r = 0; r < gridCols; r++) {
      for (let c = 0; c < gridCols; c++) {
        const b = buckets[r * gridCols + c];
        if (b.short.length === 0 && b.med.length === 0 && b.tall.length === 0) continue;

        const cx = -halfExtent + (c + 0.5) * cellSpan;
        const cz = -halfExtent + (r + 0.5) * cellSpan;
        const minY = Number.isFinite(b.minY) ? b.minY : 0;
        const maxY = Number.isFinite(b.maxY) ? b.maxY : 5;
        const cy = (minY + maxY) * 0.5;
        const rad = Math.hypot(cellSpan * 0.5, (maxY - minY) * 0.5) + 2.5;

        this.grassChunks.push({
          center: new THREE.Vector3(cx, cy, cz),
          sphere: new THREE.Sphere(new THREE.Vector3(cx, cy, cz), rad),
          shortMesh: buildMesh(shortGeo, b.short, cx, cy, cz, rad),
          shortTotal: b.short.length,
          medMesh: buildMesh(medGeo, b.med, cx, cy, cz, rad),
          medTotal: b.med.length,
          tallMesh: buildMesh(tallGeo, b.tall, cx, cy, cz, rad),
          tallTotal: b.tall.length,
        });
      }
    }

    this.activeClumps = this.totalClumps;
    this.activeBlades = this.totalClumps * 34;
  }

  private buildRiverReeds(terrain: ITerrainQuery, river: IRiverQuery): void {
    const reedGeo = new THREE.PlaneGeometry(0.044, 1.15, 1, 4);
    reedGeo.translate(0, 0.575, 0);
    const pos = reedGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const t = y / 1.15;
      pos.setX(i, pos.getX(i) * (1.0 - t * 0.90));
      pos.setZ(i, t * t * 0.24);
    }
    reedGeo.computeVertexNormals();

    const reedMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x5b7638),
      roughness: 0.68,
      side: THREE.DoubleSide,
    });
    this.injectPlantWind(reedMat, 0.14);

    const rng = createRng(55219);
    const matrices: THREE.Matrix4[] = [];
    const colors: THREE.Color[] = [];
    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    const tmpEuler = new THREE.Euler();
    const tmpScale = new THREE.Vector3();
    const tmpCol = new THREE.Color();

    for (let clump = 0; clump < 64; clump++) {
      const u = 0.08 + rng() * 0.84;
      const sample = river.sampleCurveAt(u);
      const side = rng() < 0.5 ? -1 : 1;
      const bankOffset = sample.halfWidth + (-0.35 + rng() * 1.45);
      const nx = -sample.tangent.z * side;
      const nz = sample.tangent.x * side;
      const cx = sample.point.x + nx * bankOffset;
      const cz = sample.point.z + nz * bankOffset;

      const nearDrink = river.getDrinkingSpots().some((d) => Math.hypot(d.standPos.x - cx, d.standPos.z - cz) < 2.8);
      if (nearDrink) continue;

      const stalks = 14 + Math.floor(rng() * 12);
      for (let k = 0; k < stalks; k++) {
        const ang = rng() * Math.PI * 2;
        const rad = rng() * 0.9;
        const x = cx + Math.cos(ang) * rad;
        const z = cz + Math.sin(ang) * rad;
        const y = terrain.getHeightAt(x, z);
        if (y < -0.25 || y > 0.75) continue;

        tmpEuler.set((rng() - 0.5) * 0.22, rng() * Math.PI * 2, (rng() - 0.5) * 0.22);
        tmpQuat.setFromEuler(tmpEuler);
        tmpPos.set(x, y - 0.04, z);
        const s = 0.72 + rng() * 0.55;
        tmpScale.set(s, s, s);
        matrices.push(new THREE.Matrix4().compose(tmpPos, tmpQuat, tmpScale));

        tmpCol.setHSL(0.21 + (rng() - 0.5) * 0.05, 0.36 + rng() * 0.16, 0.34 + rng() * 0.16);
        colors.push(tmpCol.clone());
      }
    }

    if (matrices.length > 0) {
      const im = new THREE.InstancedMesh(reedGeo, reedMat, matrices.length);
      im.castShadow = false;
      im.receiveShadow = true;
      matrices.forEach((m, i) => {
        im.setMatrixAt(i, m);
        im.setColorAt(i, colors[i]);
      });
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      this.group.add(im);
    }
  }

  private injectPlantWind(mat: THREE.MeshStandardMaterial, amp: number): void {
    const handle: WindShaderHandle = { uTime: { value: 0 } };
    this.plantUniforms.push(handle);

    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = handle.uTime;
      shader.vertexShader =
        `
        uniform float uTime;
        ` + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vec4 instP = vec4(0.0, 0.0, 0.0, 1.0);
        #ifdef USE_INSTANCING
          instP = instanceMatrix * instP;
        #endif
        float hW = clamp(position.y * 1.4, 0.0, 1.0);
        float sway = sin(uTime * 2.1 + instP.x * 0.31 + instP.z * 0.27) * ${amp.toFixed(3)} * hW;
        transformed.x += sway;
        transformed.z += sway * 0.6;
        `,
      );
    };
  }

  private async buildPolyHavenUnderstory(loader: AssetLoader, terrain: ITerrainQuery): Promise<void> {
    const [fernGltf, shrubGltf, weedGltf] = await Promise.all([
      loader.loadGLTF('/assets/models/env/fern_02/fern_02_opt.glb', 'Forest ferns'),
      loader.loadGLTF('/assets/models/env/shrub_03/shrub_03_opt.glb', 'Forest shrubs'),
      loader.loadGLTF('/assets/models/env/weed_plant_02/weed_plant_02_opt.glb', 'Ground plants'),
    ]);

    const extractMerged = (root: THREE.Object3D): { geo: THREE.BufferGeometry; mat: THREE.MeshStandardMaterial }[] => {
      root.updateMatrixWorld(true);
      const geos: THREE.BufferGeometry[] = [];
      let sharedMat: THREE.MeshStandardMaterial | null = null;
      const box = new THREE.Box3();
      const center = new THREE.Vector3();

      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const geo = obj.geometry.clone();
        obj.updateWorldMatrix(true, false);
        geo.applyMatrix4(obj.matrixWorld);
        // Strip non-indexed or mismatched attributes down to position/normal/uv for clean merging
        for (const key of Object.keys(geo.attributes)) {
          if (key !== 'position' && key !== 'normal' && key !== 'uv') {
            geo.deleteAttribute(key);
          }
        }
        geos.push(geo.index ? geo.toNonIndexed() : geo);

        if (!sharedMat) {
          const srcMat = obj.material as THREE.MeshStandardMaterial;
          sharedMat = srcMat.clone();
          sharedMat.side = THREE.DoubleSide;
          sharedMat.alphaTest = 0.42;
          sharedMat.transparent = false;
          this.injectPlantWind(sharedMat, 0.06);
        }
      });

      if (geos.length === 0 || !sharedMat) return [];
      const merged = mergeGeometries(geos, false);
      geos.forEach((g) => g.dispose());
      if (!merged) return [];

      merged.computeBoundingBox();
      if (merged.boundingBox) {
        box.copy(merged.boundingBox);
        box.getCenter(center);
        merged.translate(-center.x, -box.min.y, -center.z);
        merged.computeBoundingSphere();
      }
      return [{ geo: merged, mat: sharedMat }];
    };

    const ferns = extractMerged(fernGltf.scene);
    const shrubs = extractMerged(shrubGltf.scene);
    const weeds = extractMerged(weedGltf.scene);

    // 5x5 chunked understory (~34.4m cells) for tight frustum culling & smooth distance LOD
    const gridCols = 5;
    const halfExtent = 86;
    const cellSpan = (halfExtent * 2) / gridCols;
    const chunkLists: Array<Array<{ geo: THREE.BufferGeometry; mat: THREE.MeshStandardMaterial; matrices: THREE.Matrix4[]; castShadow: boolean }>> =
      Array.from({ length: gridCols * gridCols }, () => []);

    const rng = createRng(33198);
    const shuffleMatrices = (arr: THREE.Matrix4[]) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
    };
    const scatterParts = (
      parts: Array<{ geo: THREE.BufferGeometry; mat: THREE.MeshStandardMaterial }>,
      count: number,
      minScale: number,
      maxScale: number,
      minRiverDist: number,
      maxRiverDist: number,
      castShadow: boolean,
    ) => {
      if (parts.length === 0) return;
      // [chunkIdx][partIdx] -> Matrix4[]
      const batches: THREE.Matrix4[][][] = Array.from({ length: gridCols * gridCols }, () =>
        parts.map(() => []),
      );
      const up = new THREE.Vector3(0, 1, 0);
      const normal = new THREE.Vector3();
      const qAlign = new THREE.Quaternion();
      const qYaw = new THREE.Quaternion();
      const qFinal = new THREE.Quaternion();
      const pos = new THREE.Vector3();
      const scale = new THREE.Vector3();

      let placed = 0;
      for (let i = 0; i < count * 3 && placed < count; i++) {
        const ang = rng() * Math.PI * 2;
        const rad = 6 + Math.sqrt(rng()) * 78;
        const x = Math.cos(ang) * rad;
        const z = Math.sin(ang) * rad;
        const bankDist = terrain.getRiverDistanceAt(x, z);
        if (bankDist < minRiverDist || bankDist > maxRiverDist) continue;
        const y = terrain.getHeightAt(x, z);
        if (y < 0.25 || terrain.getSlopeAt(x, z) > 0.34) continue;

        const cIdx = THREE.MathUtils.clamp(Math.floor((x + halfExtent) / cellSpan), 0, gridCols - 1);
        const rIdx = THREE.MathUtils.clamp(Math.floor((z + halfExtent) / cellSpan), 0, gridCols - 1);
        const chunkIdx = rIdx * gridCols + cIdx;

        const pIdx = Math.floor(rng() * parts.length);
        const s = minScale + rng() * (maxScale - minScale);
        terrain.getNormalAt(x, z, normal);
        qAlign.setFromUnitVectors(up, normal.lerp(up, 0.72).normalize());
        qYaw.setFromAxisAngle(up, rng() * Math.PI * 2);
        qFinal.multiplyQuaternions(qAlign, qYaw);

        pos.set(x, y - 0.03, z);
        scale.setScalar(s);
        batches[chunkIdx][pIdx].push(new THREE.Matrix4().compose(pos, qFinal, scale));
        placed++;
      }

      for (let chunkIdx = 0; chunkIdx < batches.length; chunkIdx++) {
        for (let pIdx = 0; pIdx < parts.length; pIdx++) {
          const list = batches[chunkIdx][pIdx];
          if (list.length > 0) {
            shuffleMatrices(list);
            chunkLists[chunkIdx].push({
              geo: parts[pIdx].geo,
              mat: parts[pIdx].mat,
              matrices: list,
              castShadow,
            });
          }
        }
      }
    };

    scatterParts(ferns, 240, 1.25, 2.0, 1.5, 82, false);
    scatterParts(shrubs, 110, 2.5, 4.0, 2.8, 86, false);
    scatterParts(weeds, 160, 2.5, 3.8, 1.2, 72, false);

    for (let r = 0; r < gridCols; r++) {
      for (let c = 0; c < gridCols; c++) {
        const chunkItems = chunkLists[r * gridCols + c];
        if (chunkItems.length === 0) continue;

        const cx = -halfExtent + (c + 0.5) * cellSpan;
        const cz = -halfExtent + (r + 0.5) * cellSpan;
        const center = new THREE.Vector3(cx, 1.5, cz);
        const sphere = new THREE.Sphere(center, cellSpan * 0.72);
        const items: Array<{ mesh: THREE.InstancedMesh; total: number }> = [];

        for (const item of chunkItems) {
          const im = new THREE.InstancedMesh(item.geo, item.mat, item.matrices.length);
          im.castShadow = item.castShadow;
          im.receiveShadow = true;
          im.frustumCulled = false;
          for (let i = 0; i < item.matrices.length; i++) {
            im.setMatrixAt(i, item.matrices[i]);
          }
          im.instanceMatrix.needsUpdate = true;
          this.group.add(im);
          items.push({ mesh: im, total: item.matrices.length });
        }

        this.understoryChunks.push({ center, sphere, items });
      }
    }
  }

  private createMeadowBotanicalAtlas(): THREE.CanvasTexture {
    const size = 512;
    const half = size / 2;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    const rng = createRng(61823);
    const drawStem = (sx: number, sy: number, tx: number, ty: number, curveX: number, w: number, col: string) => {
      ctx.strokeStyle = col;
      ctx.lineWidth = w;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.quadraticCurveTo((sx + tx) * 0.5 + curveX, (sy + ty) * 0.5, tx, ty);
      ctx.stroke();
    };

    const drawDaisy = (cx: number, cy: number, petalCol: string, centerCol: string, r: number, petals: number) => {
      for (let i = 0; i < petals; i++) {
        const a = (i / petals) * Math.PI * 2;
        ctx.save();
        ctx.translate(cx + Math.cos(a) * r * 0.65, cy + Math.sin(a) * r * 0.65);
        ctx.rotate(a);
        ctx.fillStyle = petalCol;
        ctx.beginPath();
        ctx.ellipse(0, 0, r * 0.56, r * 0.25, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      ctx.fillStyle = centerCol;
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.34, 0, Math.PI * 2);
      ctx.fill();
    };

    // Helper for tile origin (row 0 top = y:0..256, row 1 bottom = y:256..512)
    // Tile (0,0): White woodland daisies with golden centers
    for (let i = 0; i < 6; i++) {
      const bx = half * (0.28 + rng() * 0.44);
      const by = half - 6;
      const tx = half * (0.16 + i * 0.135) + (rng() - 0.5) * 14;
      const ty = 46 + rng() * 68;
      drawStem(bx, by, tx, ty, (rng() - 0.5) * 18, 4.2, '#4a6e2d');
      drawStem(bx, by, bx + (tx - bx) * 0.45, by - 55 - rng() * 25, (rng() - 0.5) * 14, 3.6, '#5c8236');
      drawDaisy(tx, ty, '#f4f2e8', '#e6b835', 14 + rng() * 4, 8);
    }

    // Tile (1,0): Yellow meadow buttercups
    for (let i = 0; i < 6; i++) {
      const bx = half + half * (0.28 + rng() * 0.44);
      const by = half - 6;
      const tx = half + half * (0.15 + i * 0.14) + (rng() - 0.5) * 14;
      const ty = 42 + rng() * 75;
      drawStem(bx, by, tx, ty, (rng() - 0.5) * 20, 4.0, '#446829');
      drawDaisy(tx, ty, '#f3ca38', '#c68218', 13 + rng() * 4, 6);
    }

    // Tile (0,1): Periwinkle woodland bellflowers & clover tufts
    for (let i = 0; i < 7; i++) {
      const bx = half * (0.26 + rng() * 0.48);
      const by = size - 6;
      const tx = half * (0.14 + i * 0.12) + (rng() - 0.5) * 12;
      const ty = half + 44 + rng() * 82;
      drawStem(bx, by, tx, ty, (rng() - 0.5) * 18, 4.0, '#476b2d');
      drawDaisy(tx, ty, i % 2 === 0 ? '#97a6e8' : '#b79ae0', '#e9da88', 12 + rng() * 4, 5);
    }

    // Tile (1,1): Feathery golden-amber wild oat / meadow seed-heads
    for (let i = 0; i < 7; i++) {
      const bx = half + half * (0.26 + rng() * 0.48);
      const by = size - 6;
      const tx = half + half * (0.14 + i * 0.12) + (rng() - 0.5) * 16;
      const ty = half + 26 + rng() * 46;
      drawStem(bx, by, tx, ty, (rng() - 0.5) * 24, 3.8, '#737f3b');
      for (let s = 0; s < 5; s++) {
        const t = 0.25 + s * 0.16;
        const sx = THREE.MathUtils.lerp(bx, tx, t);
        const sy = THREE.MathUtils.lerp(by, ty, t);
        ctx.fillStyle = s > 2 ? '#e2c46d' : '#c6ab54';
        ctx.beginPath();
        ctx.ellipse(sx + (s % 2 === 0 ? -9 : 9), sy, 8, 3.6, s % 2 === 0 ? -0.5 : 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    this.bleedTransparentRgb(ctx, size, size, [78, 102, 46]);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  }

  private buildMeadowWildflowers(terrain: ITerrainQuery, collision: ICollisionWorld): void {
    const atlas = this.createMeadowBotanicalAtlas();
    const mat = new THREE.MeshStandardMaterial({
      map: atlas,
      alphaTest: 0.42,
      transparent: false,
      side: THREE.DoubleSide,
      roughness: 0.72,
      metalness: 0.0,
    });
    this.injectBotanicalShader(mat, { isGrassTuft: false, isCardAtlas: true, cacheKey: 'meadow-botanical-cards-v2' });

    // Build 4 crossed-quad geometries mapped cleanly inside each 2x2 atlas quadrant
    const tileCoords: Array<[number, number]> = [
      [0, 1], // GL row top -> Tile (0,0) white daisies
      [1, 1], // Tile (1,0) buttercups
      [0, 0], // GL row bottom -> Tile (0,1) bellflowers
      [1, 0], // Tile (1,1) golden seed-heads
    ];
    const variantGeos = tileCoords.map(([gx, gy]) => {
      const cardA = new THREE.PlaneGeometry(0.38, 0.42, 1, 2);
      cardA.translate(0, 0.21, 0);
      const cardB = cardA.clone();
      cardB.rotateY(Math.PI * 0.48);

      const u0 = gx * 0.5 + 0.015;
      const u1 = (gx + 1) * 0.5 - 0.015;
      const v0 = gy * 0.5 + 0.015;
      const v1 = (gy + 1) * 0.5 - 0.015;
      for (const g of [cardA, cardB]) {
        const uv = g.attributes.uv as THREE.BufferAttribute;
        const pAttr = g.attributes.position as THREE.BufferAttribute;
        const nAttr = g.attributes.normal as THREE.BufferAttribute;
        for (let k = 0; k < uv.count; k++) {
          uv.setXY(k, THREE.MathUtils.lerp(u0, u1, uv.getX(k)), THREE.MathUtils.lerp(v0, v1, uv.getY(k)));
          const px = pAttr.getX(k);
          const pz = pAttr.getZ(k);
          const nLen = Math.hypot(px * 0.45, 0.92, pz * 0.45) || 1;
          nAttr.setXYZ(k, (px * 0.45) / nLen, 0.92 / nLen, (pz * 0.45) / nLen);
        }
      }
      const merged = mergeGeometries([cardA, cardB], false)!;
      cardA.dispose();
      cardB.dispose();
      return merged;
    });

    const gridCols = 5;
    const halfExtent = 84;
    const cellSpan = (halfExtent * 2) / gridCols;
    const buckets: THREE.Matrix4[][][] = Array.from({ length: gridCols * gridCols }, () =>
      variantGeos.map(() => []),
    );

    const rng = createRng(91247);
    const up = new THREE.Vector3(0, 1, 0);
    const qYaw = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const mat4 = new THREE.Matrix4();

    let placed = 0;
    for (let attempt = 0; attempt < 11500 && placed < 3600; attempt++) {
      const ang = rng() * Math.PI * 2;
      const rad = Math.sqrt(rng()) * 78;
      const x = Math.cos(ang) * rad;
      const z = Math.sin(ang) * rad;
      const bankDist = terrain.getRiverDistanceAt(x, z);
      if (bankDist < 0.7 || terrain.getHeightAt(x, z) < 0.14 || terrain.getSlopeAt(x, z) > 0.30) continue;
      if (collision.isBlocked(x, z, 0.85)) continue;

      const patch = fbm2D(x * 0.08 + 2.2, z * 0.08 - 3.4, 2);
      const meadowBoost = 1.0 - THREE.MathUtils.smoothstep(Math.hypot(x - 4, z - 12), 14, 48);
      if (rng() > 0.25 + patch * 0.55 + meadowBoost * 0.35) continue;

      const cIdx = THREE.MathUtils.clamp(Math.floor((x + halfExtent) / cellSpan), 0, gridCols - 1);
      const rIdx = THREE.MathUtils.clamp(Math.floor((z + halfExtent) / cellSpan), 0, gridCols - 1);
      const chunkIdx = rIdx * gridCols + cIdx;

      // Bias golden seed-heads slightly higher near riverbanks/meadows, blossoms inside clearings
      const rVar = rng();
      const vIdx = bankDist < 5.5 && rVar < 0.45 ? 3 : Math.floor(rng() * 4);

      const y = terrain.getHeightAt(x, z);
      const s = 0.82 + rng() * 0.55;
      qYaw.setFromAxisAngle(up, rng() * Math.PI * 2);
      pos.set(x, y - 0.02, z);
      scale.set(s, s * (vIdx === 3 ? 1.18 : 0.95), s);
      mat4.compose(pos, qYaw, scale);
      buckets[chunkIdx][vIdx].push(mat4.clone());
      placed++;
    }

    for (let r = 0; r < gridCols; r++) {
      for (let c = 0; c < gridCols; c++) {
        const lists = buckets[r * gridCols + c];
        const cx = -halfExtent + (c + 0.5) * cellSpan;
        const cz = -halfExtent + (r + 0.5) * cellSpan;
        const center = new THREE.Vector3(cx, 1.0, cz);
        const sphere = new THREE.Sphere(center, cellSpan * 0.72);
        const items: Array<{ mesh: THREE.InstancedMesh; total: number }> = [];

        for (let vIdx = 0; vIdx < variantGeos.length; vIdx++) {
          const list = lists[vIdx];
          if (list.length === 0) continue;
          const im = new THREE.InstancedMesh(variantGeos[vIdx], mat, list.length);
          im.castShadow = false;
          im.receiveShadow = true;
          im.frustumCulled = false;
          for (let k = 0; k < list.length; k++) {
            im.setMatrixAt(k, list[k]);
          }
          im.instanceMatrix.needsUpdate = true;
          this.group.add(im);
          items.push({ mesh: im, total: list.length });
        }

        if (items.length > 0) {
          this.wildflowerChunks.push({ center, sphere, items });
        }
      }
    }
  }

  private createFallenLeafTexture(kind: 'birch' | 'oak'): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    ctx.save();
    // Base neutral-warm ivory silhouette so instanceColor gold/amber/russet multiplies vividly
    ctx.fillStyle = '#eee6d4';
    ctx.strokeStyle = '#9c8c6c';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (kind === 'birch') {
      // Serrated ovate birch leaf
      ctx.beginPath();
      ctx.moveTo(128, 224);
      ctx.bezierCurveTo(64, 198, 52, 134, 72, 88);
      ctx.quadraticCurveTo(96, 44, 128, 24);
      ctx.quadraticCurveTo(160, 44, 184, 88);
      ctx.bezierCurveTo(204, 134, 192, 198, 128, 224);
      ctx.closePath();
      ctx.fill();

      // Stem + central midrib
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(128, 244);
      ctx.lineTo(128, 36);
      ctx.stroke();

      // Angled lateral veins
      ctx.lineWidth = 2.6;
      for (let i = 0; i < 5; i++) {
        const y = 190 - i * 30;
        const w = 44 - i * 6;
        ctx.beginPath();
        ctx.moveTo(128, y);
        ctx.lineTo(128 - w, y - 20);
        ctx.moveTo(128, y);
        ctx.lineTo(128 + w, y - 20);
        ctx.stroke();
      }
    } else {
      // Classic multi-lobed oak leaf silhouette
      ctx.beginPath();
      ctx.moveTo(128, 228);
      ctx.bezierCurveTo(108, 222, 102, 206, 78, 194);
      ctx.bezierCurveTo(52, 182, 54, 160, 84, 154);
      ctx.bezierCurveTo(44, 140, 46, 112, 82, 108);
      ctx.bezierCurveTo(50, 88, 60, 60, 96, 66);
      ctx.bezierCurveTo(92, 40, 110, 24, 128, 24);
      ctx.bezierCurveTo(146, 24, 164, 40, 160, 66);
      ctx.bezierCurveTo(196, 60, 206, 88, 174, 108);
      ctx.bezierCurveTo(210, 112, 212, 140, 172, 154);
      ctx.bezierCurveTo(202, 160, 204, 182, 178, 194);
      ctx.bezierCurveTo(154, 206, 148, 222, 128, 228);
      ctx.closePath();
      ctx.fill();

      // Stem + central midrib + lobe veins
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(128, 244);
      ctx.lineTo(128, 38);
      ctx.stroke();

      ctx.lineWidth = 2.6;
      for (const [vx, vy, y0] of [
        [52, 28, 192],
        [56, 30, 142],
        [44, 30, 96],
      ]) {
        ctx.beginPath();
        ctx.moveTo(128, y0);
        ctx.lineTo(128 - vx, y0 - vy);
        ctx.moveTo(128, y0);
        ctx.lineTo(128 + vx, y0 - vy);
        ctx.stroke();
      }
    }
    ctx.restore();

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  }

  private buildFallenLeafLitter(
    terrain: ITerrainQuery,
    treePlacements: ReadonlyArray<{ x: number; z: number; species: string; scale: number }>,
  ): void {
    const birchLeafTex = this.createFallenLeafTexture('birch');
    const oakLeafTex = this.createFallenLeafTexture('oak');

    const makeLeafMat = (tex: THREE.Texture) =>
      new THREE.MeshStandardMaterial({
        map: tex,
        alphaTest: 0.42,
        transparent: false,
        side: THREE.DoubleSide,
        roughness: 0.80,
        metalness: 0.0,
      });

    const leafMatBirch = makeLeafMat(birchLeafTex);
    const leafMatOak = makeLeafMat(oakLeafTex);

    const leafGeo = new THREE.PlaneGeometry(0.22, 0.22, 1, 1);
    leafGeo.rotateX(-Math.PI / 2);

    const gridCols = 5;
    const halfExtent = 84;
    const cellSpan = (halfExtent * 2) / gridCols;
    const birchBuckets: Array<Array<{ mat: THREE.Matrix4; col: THREE.Color }>> = Array.from(
      { length: gridCols * gridCols },
      () => [],
    );
    const oakBuckets: Array<Array<{ mat: THREE.Matrix4; col: THREE.Color }>> = Array.from(
      { length: gridCols * gridCols },
      () => [],
    );

    const rng = createRng(52041);
    const up = new THREE.Vector3(0, 1, 0);
    const normal = new THREE.Vector3();
    const qAlign = new THREE.Quaternion();
    const qYaw = new THREE.Quaternion();
    const qFinal = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scale = new THREE.Vector3();
    const col = new THREE.Color();

    const broadTrees = treePlacements.filter((t) => t.species === 'birch' || t.species === 'oak');
    let placed = 0;
    for (let i = 0; i < broadTrees.length && placed < 2400; i++) {
      const tr = broadTrees[i];
      const perTree = tr.species === 'birch' ? 12 : 10;
      for (let j = 0; j < perTree && placed < 2400; j++) {
        const ang = rng() * Math.PI * 2;
        const rad = 0.7 + Math.sqrt(rng()) * 5.8;
        const x = tr.x + Math.cos(ang) * rad;
        const z = tr.z + Math.sin(ang) * rad;
        if (Math.abs(x) > 82 || Math.abs(z) > 82) continue;
        if (terrain.getRiverDistanceAt(x, z) < 0.65) continue;
        const y = terrain.getHeightAt(x, z);
        if (y < 0.15) continue;

        const cIdx = THREE.MathUtils.clamp(Math.floor((x + halfExtent) / cellSpan), 0, gridCols - 1);
        const rIdx = THREE.MathUtils.clamp(Math.floor((z + halfExtent) / cellSpan), 0, gridCols - 1);
        const chunkIdx = rIdx * gridCols + cIdx;

        terrain.getNormalAt(x, z, normal);
        qAlign.setFromUnitVectors(up, normal);
        qYaw.setFromAxisAngle(up, rng() * Math.PI * 2);
        qFinal.multiplyQuaternions(qAlign, qYaw);

        const s = 0.78 + rng() * 0.68;
        pos.set(x, y + 0.022, z);
        scale.set(s, s, s);
        const mat = new THREE.Matrix4().compose(pos, qFinal, scale);

        if (tr.species === 'birch') {
          col.setHSL(0.115 + (rng() - 0.5) * 0.035, 0.62 + rng() * 0.22, 0.62 + rng() * 0.20);
          birchBuckets[chunkIdx].push({ mat, col: col.clone() });
        } else {
          col.setHSL(0.068 + (rng() - 0.5) * 0.04, 0.54 + rng() * 0.24, 0.48 + rng() * 0.18);
          oakBuckets[chunkIdx].push({ mat, col: col.clone() });
        }
        placed++;
      }
    }

    for (let r = 0; r < gridCols; r++) {
      for (let c = 0; c < gridCols; c++) {
        const idx = r * gridCols + c;
        const bList = birchBuckets[idx];
        const oList = oakBuckets[idx];
        if (bList.length === 0 && oList.length === 0) continue;

        const cx = -halfExtent + (c + 0.5) * cellSpan;
        const cz = -halfExtent + (r + 0.5) * cellSpan;
        const center = new THREE.Vector3(cx, 1.0, cz);
        const sphere = new THREE.Sphere(center, cellSpan * 0.72);
        const items: Array<{ mesh: THREE.InstancedMesh; total: number }> = [];

        const pushChunkMesh = (list: Array<{ mat: THREE.Matrix4; col: THREE.Color }>, m: THREE.Material) => {
          if (list.length === 0) return;
          const im = new THREE.InstancedMesh(leafGeo, m, list.length);
          im.castShadow = false;
          im.receiveShadow = true;
          im.frustumCulled = false;
          for (let k = 0; k < list.length; k++) {
            im.setMatrixAt(k, list[k].mat);
            im.setColorAt(k, list[k].col);
          }
          im.instanceMatrix.needsUpdate = true;
          if (im.instanceColor) im.instanceColor.needsUpdate = true;
          this.group.add(im);
          items.push({ mesh: im, total: list.length });
        };

        pushChunkMesh(bList, leafMatBirch);
        pushChunkMesh(oList, leafMatOak);
        this.leafLitterChunks.push({ center, sphere, items });
      }
    }
  }

  public setDeerPositions(positions: ReadonlyArray<{ x: number; y: number; z: number }>): void {
    const arr = this.grassUniforms.uDeerPositions.value;
    for (let i = 0; i < DEER_SLOTS; i++) {
      if (i < positions.length) {
        const p = positions[i];
        arr[i].set(p.x, p.y, p.z, 1.35);
      } else {
        arr[i].set(9999, 0, 9999, 0);
      }
    }
  }

  public updateLOD(camera: THREE.Camera, qualityGrassScale = 1.0, maxDist = 80): void {
    camera.getWorldDirection(this.tmpCamDir);
    const moved = this.lastCamPos.distanceToSquared(camera.position) > 1.0;
    const turned = this.lastCamDir.dot(this.tmpCamDir) < 0.996;
    const settingsChanged =
      Math.abs(qualityGrassScale - this.lastQualityScale) > 0.01 ||
      Math.abs(maxDist - this.lastMaxDist) > 0.5;

    this.grassUniforms.uCameraPos.value.copy(camera.position);
    this.grassUniforms.uMaxDist.value = maxDist;

    if (!moved && !turned && !settingsChanged) return;

    this.lastCamPos.copy(camera.position);
    this.lastCamDir.copy(this.tmpCamDir);
    this.lastQualityScale = qualityGrassScale;
    this.lastMaxDist = maxDist;

    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    let clumpsSum = 0;
    let bladesSum = 0;
    const midEnd = Math.min(45, maxDist * 0.6);

    for (let i = 0; i < this.grassChunks.length; i++) {
      const ch = this.grassChunks[i];
      const dist = ch.center.distanceTo(camera.position);
      const approxEdgeDist = Math.max(0, dist - ch.sphere.radius * 0.65);

      const inView = approxEdgeDist <= maxDist && this.frustum.intersectsSphere(ch.sphere);
      if (!inView) {
        if (ch.shortMesh) ch.shortMesh.visible = false;
        if (ch.medMesh) ch.medMesh.visible = false;
        if (ch.tallMesh) ch.tallMesh.visible = false;
        continue;
      }

      // 4-band smooth density curve: NEAR (0-20m) 100%, MID (20-45m) 100->42%, FAR (45-80m) 42->14%, >maxDist 0%
      let shortFrac: number;
      let medFrac: number;
      let tallFrac: number;

      if (approxEdgeDist <= 20) {
        shortFrac = 1.0;
        medFrac = 1.0;
        tallFrac = 1.0;
      } else if (approxEdgeDist <= midEnd) {
        const t = (approxEdgeDist - 20) / Math.max(midEnd - 20, 1);
        shortFrac = THREE.MathUtils.lerp(1.0, 0.52, t);
        medFrac = THREE.MathUtils.lerp(1.0, 0.40, t);
        tallFrac = THREE.MathUtils.lerp(1.0, 0.15, t);
      } else {
        const t = THREE.MathUtils.clamp((approxEdgeDist - midEnd) / Math.max(maxDist - midEnd, 1), 0, 1);
        shortFrac = THREE.MathUtils.lerp(0.52, 0.24, t);
        medFrac = THREE.MathUtils.lerp(0.40, 0.10, t);
        tallFrac = 0.0;
      }

      shortFrac *= qualityGrassScale;
      medFrac *= qualityGrassScale;
      tallFrac *= qualityGrassScale;

      if (ch.shortMesh) {
        const c = Math.ceil(ch.shortTotal * Math.min(1, shortFrac));
        ch.shortMesh.count = c;
        ch.shortMesh.visible = c > 0;
        clumpsSum += c;
        bladesSum += c * 36;
      }
      if (ch.medMesh) {
        const c = Math.ceil(ch.medTotal * Math.min(1, medFrac));
        ch.medMesh.count = c;
        ch.medMesh.visible = c > 0;
        clumpsSum += c;
        bladesSum += c * 32;
      }
      if (ch.tallMesh) {
        const c = Math.floor(ch.tallTotal * Math.min(1, tallFrac));
        ch.tallMesh.count = c;
        ch.tallMesh.visible = c > 0;
        clumpsSum += c;
        bladesSum += c * 26;
      }
    }

    // Frustum & smooth distance LOD on Poly Haven 5x5 understory chunks
    const understoryMax = Math.min(maxDist, 64);
    for (let i = 0; i < this.understoryChunks.length; i++) {
      const uc = this.understoryChunks[i];
      const approxEdgeDist = Math.max(0, uc.center.distanceTo(camera.position) - uc.sphere.radius * 0.65);
      const inView = approxEdgeDist <= understoryMax && this.frustum.intersectsSphere(uc.sphere);
      if (!inView) {
        for (let j = 0; j < uc.items.length; j++) {
          uc.items[j].mesh.visible = false;
        }
        continue;
      }

      let frac: number;
      if (approxEdgeDist <= 20) {
        frac = 1.0;
      } else if (approxEdgeDist <= 42) {
        const t = (approxEdgeDist - 20) / 22;
        frac = THREE.MathUtils.lerp(1.0, 0.42, t);
      } else {
        const t = THREE.MathUtils.clamp((approxEdgeDist - 42) / Math.max(understoryMax - 42, 1), 0, 1);
        frac = THREE.MathUtils.lerp(0.42, 0.10, t);
      }
      frac *= qualityGrassScale;

      for (let j = 0; j < uc.items.length; j++) {
        const item = uc.items[j];
        const count = Math.ceil(item.total * Math.min(1, frac));
        item.mesh.count = count;
        item.mesh.visible = count > 0;
      }
    }

    // Frustum & distance cull wildflowers & golden seed-heads (<= 46m)
    const flowerMax = Math.min(maxDist, 46);
    for (let i = 0; i < this.wildflowerChunks.length; i++) {
      const wc = this.wildflowerChunks[i];
      const approxEdgeDist = Math.max(0, wc.center.distanceTo(camera.position) - wc.sphere.radius * 0.65);
      const inView = approxEdgeDist <= flowerMax && this.frustum.intersectsSphere(wc.sphere);
      if (!inView) {
        for (let j = 0; j < wc.items.length; j++) wc.items[j].mesh.visible = false;
        continue;
      }
      const frac =
        (approxEdgeDist <= 18
          ? 1.0
          : THREE.MathUtils.lerp(1.0, 0.22, THREE.MathUtils.clamp((approxEdgeDist - 18) / (flowerMax - 18), 0, 1))) *
        qualityGrassScale;
      for (let j = 0; j < wc.items.length; j++) {
        const item = wc.items[j];
        const count = Math.ceil(item.total * Math.min(1, frac));
        item.mesh.count = count;
        item.mesh.visible = count > 0;
      }
    }

    // Frustum & distance cull fallen birch/oak leaf litter (<= 44m)
    const leafMax = Math.min(maxDist, 44);
    for (let i = 0; i < this.leafLitterChunks.length; i++) {
      const lc = this.leafLitterChunks[i];
      const approxEdgeDist = Math.max(0, lc.center.distanceTo(camera.position) - lc.sphere.radius * 0.65);
      const inView = approxEdgeDist <= leafMax && this.frustum.intersectsSphere(lc.sphere);
      for (let j = 0; j < lc.items.length; j++) {
        const item = lc.items[j];
        if (!inView) {
          item.mesh.visible = false;
        } else {
          const count = Math.ceil(item.total * Math.min(1, qualityGrassScale));
          item.mesh.count = count;
          item.mesh.visible = count > 0;
        }
      }
    }

    this.activeClumps = clumpsSum;
    this.activeBlades = bladesSum;
  }

  public getGrassBladeCount(): number {
    return this.totalClumps;
  }

  public getActiveGrassInstances(): { clumps: number; blades: number; totalClumps: number } {
    return {
      clumps: this.activeClumps,
      blades: this.activeBlades,
      totalClumps: this.totalClumps,
    };
  }

  public update(_dt: number, elapsed: number): void {
    this.grassUniforms.uTime.value = elapsed;
    for (let i = 0; i < this.plantUniforms.length; i++) {
      this.plantUniforms[i].uTime.value = elapsed;
    }
  }
}

function smoothstepNoise(v: number): number {
  return THREE.MathUtils.clamp(0.65 + v * 0.65, 0.25, 1.0);
}
