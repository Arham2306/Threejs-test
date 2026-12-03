import * as THREE from 'three';
import type { AssetLoader } from '../core/AssetLoader';
import { WORLD_HALF, WORLD_SIZE } from './RiverSystem';

export function buildCanopyAoTexture(
  trees: ReadonlyArray<{ x: number; z: number; scale: number; trunkRadius: number }>,
  boulders: ReadonlyArray<{ x: number; z: number; radius: number }>,
): THREE.DataTexture {
  const res = 256;
  const grid = new Float32Array(res * res);
  grid.fill(1.0);

  const splatMin = (wx: number, wz: number, radius: number, minVal: number) => {
    const minGx = Math.max(0, Math.floor(((wx - radius + WORLD_HALF) / WORLD_SIZE) * (res - 1)));
    const maxGx = Math.min(res - 1, Math.ceil(((wx + radius + WORLD_HALF) / WORLD_SIZE) * (res - 1)));
    const minGz = Math.max(0, Math.floor(((wz - radius + WORLD_HALF) / WORLD_SIZE) * (res - 1)));
    const maxGz = Math.min(res - 1, Math.ceil(((wz + radius + WORLD_HALF) / WORLD_SIZE) * (res - 1)));
    const rSq = radius * radius;
    for (let gz = minGz; gz <= maxGz; gz++) {
      const z = -WORLD_HALF + (gz / (res - 1)) * WORLD_SIZE;
      const dz = z - wz;
      for (let gx = minGx; gx <= maxGx; gx++) {
        const x = -WORLD_HALF + (gx / (res - 1)) * WORLD_SIZE;
        const dx = x - wx;
        const dSq = dx * dx + dz * dz;
        if (dSq >= rSq) continue;
        const t = Math.sqrt(dSq) / radius;
        const smooth = t * t * (3 - 2 * t);
        const val = minVal + (1.0 - minVal) * smooth;
        const idx = gz * res + gx;
        if (val < grid[idx]) {
          grid[idx] = val;
        }
      }
    }
  };

  for (let i = 0; i < trees.length; i++) {
    const t = trees[i];
    const crownRad = 4.2 + t.scale * 12.0;
    splatMin(t.x, t.z, crownRad, 0.66);
    const trunkRad = t.trunkRadius * 2.4 + 0.55;
    splatMin(t.x, t.z, trunkRad, 0.42);
  }

  for (let i = 0; i < boulders.length; i++) {
    const b = boulders[i];
    splatMin(b.x, b.z, b.radius * 1.45, 0.52);
  }

  const data = new Uint8Array(res * res * 4);
  for (let i = 0; i < grid.length; i++) {
    const v = THREE.MathUtils.clamp(Math.round(grid[i] * 255), 0, 255);
    data[i * 4] = v;
    data[i * 4 + 1] = v;
    data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }

  const tex = new THREE.DataTexture(data, res, res, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

interface TerrainLayerMaps {
  diff: THREE.Texture;
  nor: THREE.Texture;
  arm: THREE.Texture;
}

async function loadLayer(loader: AssetLoader, name: string): Promise<TerrainLayerMaps> {
  const base = `/assets/textures/terrain/${name}/${name}`;
  const [diff, nor, arm] = await Promise.all([
    loader.loadTexture(`${base}_diff_1k.jpg`, { colorSpace: THREE.SRGBColorSpace }, `${name} diffuse`),
    loader.loadTexture(`${base}_nor_gl_1k.jpg`, {}, `${name} normal`),
    loader.loadTexture(`${base}_arm_1k.jpg`, {}, `${name} ARM`),
  ]);
  return { diff, nor, arm };
}

export async function createTerrainPBRMaterial(
  loader: AssetLoader,
  canopyAoTexture?: THREE.DataTexture,
): Promise<THREE.MeshStandardMaterial> {
  const [grass, forest, river, rock] = await Promise.all([
    loadLayer(loader, 'leafy_grass'),
    loadLayer(loader, 'forest_floor'),
    loadLayer(loader, 'river_small_rocks'),
    loadLayer(loader, 'mossy_rock'),
  ]);

  const aoTex = canopyAoTexture ?? buildCanopyAoTexture([], []);

  const material = new THREE.MeshStandardMaterial({
    map: grass.diff,
    normalMap: grass.nor,
    normalScale: new THREE.Vector2(1.0, 1.0),
    roughness: 0.92,
    metalness: 0.0,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uGrassDiff = { value: grass.diff };
    shader.uniforms.uGrassNor = { value: grass.nor };
    shader.uniforms.uGrassArm = { value: grass.arm };

    shader.uniforms.uForestDiff = { value: forest.diff };
    shader.uniforms.uForestNor = { value: forest.nor };
    shader.uniforms.uForestArm = { value: forest.arm };

    shader.uniforms.uRiverDiff = { value: river.diff };
    shader.uniforms.uRiverNor = { value: river.nor };
    shader.uniforms.uRiverArm = { value: river.arm };

    shader.uniforms.uRockDiff = { value: rock.diff };
    shader.uniforms.uRockNor = { value: rock.nor };
    shader.uniforms.uRockArm = { value: rock.arm };
    shader.uniforms.uCanopyAoMap = { value: aoTex };

    shader.vertexShader =
      `
      attribute float aRiverDist;
      attribute float aSlope;
      varying vec3 vTerrainWorldPos;
      varying float vRiverDist;
      varying float vSlope;
      varying float vMacroN;
      varying float vMossN;
      varying float vTerrainCamDist;

      float terrainVHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float terrainVNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = terrainVHash(i);
        float b = terrainVHash(i + vec2(1.0, 0.0));
        float c = terrainVHash(i + vec2(0.0, 1.0));
        float d = terrainVHash(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }
      ` + shader.vertexShader;

    shader.vertexShader = shader.vertexShader.replace(
      '#include <worldpos_vertex>',
      `
      #include <worldpos_vertex>
      vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
      vRiverDist = aRiverDist;
      vSlope = aSlope;
      vMacroN = terrainVNoise(vTerrainWorldPos.xz * 0.065);
      vMossN = terrainVNoise(vTerrainWorldPos.xz * 0.13 - 2.7);
      vTerrainCamDist = length(vTerrainWorldPos - cameraPosition);
      `,
    );

    shader.fragmentShader =
      `
      uniform sampler2D uGrassDiff;
      uniform sampler2D uGrassNor;
      uniform sampler2D uGrassArm;

      uniform sampler2D uForestDiff;
      uniform sampler2D uForestNor;
      uniform sampler2D uForestArm;

      uniform sampler2D uRiverDiff;
      uniform sampler2D uRiverNor;
      uniform sampler2D uRiverArm;

      uniform sampler2D uRockDiff;
      uniform sampler2D uRockNor;
      uniform sampler2D uRockArm;
      uniform sampler2D uCanopyAoMap;

      varying vec3 vTerrainWorldPos;
      varying float vRiverDist;
      varying float vSlope;
      varying float vMacroN;
      varying float vMossN;
      varying float vTerrainCamDist;

      float terrainHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float terrainNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = terrainHash(i);
        float b = terrainHash(i + vec2(1.0, 0.0));
        float c = terrainHash(i + vec2(0.0, 1.0));
        float d = terrainHash(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }

      // Dual-scale anti-tiling diffuse near camera, single-tap at distance
      vec3 sampleDiffAdaptive(sampler2D tex, vec2 worldXZ, float scaleA, float scaleB, float noiseVal, bool nearCam) {
        vec2 uvA = worldXZ * scaleA;
        vec3 res = texture2D(tex, uvA).rgb;
        if (nearCam) {
          vec2 uvB = vec2(worldXZ.x * 0.86 - worldXZ.y * 0.5, worldXZ.x * 0.5 + worldXZ.y * 0.86) * scaleB + vec2(0.37, 0.71);
          res = mix(res, texture2D(tex, uvB).rgb, smoothstep(0.22, 0.78, noiseVal));
        }
        return res;
      }

      // Cheap single-tap warped UV lookup for Normal & ARM
      vec2 warpUv(vec2 worldXZ, float scale) {
        return worldXZ * scale + sin(worldXZ.yx * 0.16) * 0.11;
      }
      ` + shader.fragmentShader;

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `
      vec2 wxz = vTerrainWorldPos.xz;
      float macroN = vMacroN;
      float detailN = terrainNoise(wxz * 0.24 + 5.1);
      float patchN = macroN * 0.65 + detailN * 0.35;
      float mossN = vMossN;
      bool nearDiff = vTerrainCamDist < 28.0;

      // Compute biological layer weights
      float wRiver = 1.0 - smoothstep(-0.2, 1.6 + (macroN - 0.5) * 0.9, vRiverDist);
      float wRock = smoothstep(0.16, 0.40, vSlope + (macroN - 0.5) * 0.06);

      float meadowDist = length((wxz - vec2(4.0, 10.0)) * vec2(0.85, 1.05));
      float meadowFactor = 1.0 - smoothstep(16.0, 44.0, meadowDist);
      float forestFactor = clamp(smoothstep(2.0, 5.8, vTerrainWorldPos.y) + (1.0 - meadowFactor) * 0.48 + (macroN - 0.5) * 0.32, 0.0, 1.0);

      float landMask = max(1.0 - wRiver, 0.0001);
      float rockShare = wRock * landMask;
      float vegShare = max(landMask - rockShare, 0.0);
      float wForest = vegShare * forestFactor;
      float wGrass = vegShare * (1.0 - forestFactor);

      // Accumulate diffuse ONLY for layers with meaningful weight (> 0.015)
      vec3 blendedAlbedo = vec3(0.0);

      if (wGrass > 0.015) {
        vec3 cG = sampleDiffAdaptive(uGrassDiff, wxz, 0.26, 0.11, patchN, nearDiff) * vec3(0.42, 0.58, 0.26);
        vec3 mossCol = vec3(0.11, 0.22, 0.06);
        vec3 soilTint = vec3(0.18, 0.14, 0.08);
        cG = mix(cG, mossCol, smoothstep(0.50, 0.82, mossN) * 0.44);
        cG = mix(cG, soilTint, smoothstep(0.66, 0.92, detailN) * 0.18);
        blendedAlbedo += cG * wGrass;
      }

      float canopyAo = texture2D(uCanopyAoMap, clamp((wxz + ${(WORLD_SIZE).toFixed(1)} * 0.5) / ${(WORLD_SIZE).toFixed(1)}, 0.0, 1.0)).r;

      if (wForest > 0.015) {
        vec3 cF = sampleDiffAdaptive(uForestDiff, wxz, 0.24, 0.10, patchN, nearDiff) * vec3(0.74, 0.76, 0.62);
        cF = mix(cF, vec3(0.12, 0.20, 0.08), smoothstep(0.50, 0.82, mossN) * 0.36);
        float leafLitter = smoothstep(0.92, 0.58, canopyAo) * smoothstep(0.32, 0.76, detailN);
        cF = mix(cF, vec3(0.34, 0.23, 0.10), leafLitter * 0.42);
        blendedAlbedo += cF * wForest;
      }

      if (wRiver > 0.015) {
        vec3 cRiv = sampleDiffAdaptive(uRiverDiff, wxz, 0.35, 0.16, patchN, nearDiff) * vec3(0.66, 0.62, 0.52);
        cRiv = mix(cRiv, vec3(0.12, 0.17, 0.08), smoothstep(0.2, 1.6, vRiverDist) * smoothstep(0.45, 0.80, mossN) * 0.38);
        blendedAlbedo += cRiv * wRiver;
      }

      if (rockShare > 0.015) {
        vec3 cRk = sampleDiffAdaptive(uRockDiff, wxz, 0.22, 0.09, patchN, nearDiff);
        blendedAlbedo += cRk * rockShare;
      }

      // Single dominant-layer ARM & Normal lookup (< 42m), flat defaults beyond
      vec3 blendedArm = vec3(0.85, 0.90, 0.0);
      vec3 blendedMapN = vec3(0.0, 0.0, 1.0);
      if (vTerrainCamDist < 42.0) {
        if (wGrass >= wForest && wGrass >= wRiver && wGrass >= rockShare) {
          vec2 uvD = warpUv(wxz, 0.20);
          blendedArm = texture2D(uGrassArm, uvD).rgb;
          blendedMapN = texture2D(uGrassNor, uvD).xyz * 2.0 - 1.0;
        } else if (wForest >= wRiver && wForest >= rockShare) {
          vec2 uvD = warpUv(wxz, 0.19);
          blendedArm = texture2D(uForestArm, uvD).rgb;
          blendedMapN = texture2D(uForestNor, uvD).xyz * 2.0 - 1.0;
        } else if (wRiver >= rockShare) {
          vec2 uvD = warpUv(wxz, 0.28);
          blendedArm = texture2D(uRiverArm, uvD).rgb;
          blendedMapN = texture2D(uRiverNor, uvD).xyz * 2.0 - 1.0;
        } else {
          vec2 uvD = warpUv(wxz, 0.18);
          blendedArm = texture2D(uRockArm, uvD).rgb;
          blendedMapN = texture2D(uRockNor, uvD).xyz * 2.0 - 1.0;
        }
      }

      blendedAlbedo *= mix(0.85, 1.12, macroN);

      float wetness = (1.0 - smoothstep(-0.15, 0.62, vTerrainWorldPos.y)) * (1.0 - smoothstep(0.4, 4.6, vRiverDist));
      float submerged = 1.0 - smoothstep(-0.35, 0.05, vTerrainWorldPos.y);
      blendedAlbedo *= mix(1.0, 0.42, max(wetness, submerged));

      diffuseColor.rgb = blendedAlbedo;
      `,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      `
      float roughnessFactor = clamp(blendedArm.g * roughness, 0.18, 0.98);
      float wetShoreMask = wetness * smoothstep(-0.08, 0.08, vTerrainWorldPos.y);
      roughnessFactor = mix(roughnessFactor, 0.24, wetShoreMask);
      if (vTerrainWorldPos.y <= 0.0) {
        roughnessFactor = max(roughnessFactor, 0.78);
      }
      `,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <aomap_fragment>',
      `
      #include <aomap_fragment>
      float terrainAo = mix(0.55, 1.0, blendedArm.r);
      reflectedLight.indirectDiffuse *= terrainAo * canopyAo;
      reflectedLight.directDiffuse *= mix(0.62, 1.0, canopyAo);
      `,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_maps>',
      `
      vec3 mapN = normalize(blendedMapN + vec3(0.0, 0.0, 0.001));
      mapN.xy *= mix(1.0, 0.45, wetness);
      normal = normalize(tbn * mapN);
      `,
    );
  };

  material.customProgramCacheKey = () => 'terrain-4layer-pbr-v3-opt';
  return material;
}
