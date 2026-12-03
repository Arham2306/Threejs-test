import * as THREE from 'three';
import type { AssetLoader } from '../core/AssetLoader';
import { MAX_RIVER_ROCKS, WORLD_SIZE } from './RiverSystem';

export interface WaterMaterialParams {
  loader: AssetLoader;
  heightTexture: THREE.DataTexture;
  flowWakeTexture: THREE.DataTexture;
  reflectionTexture: THREE.Texture;
  refractionTexture: THREE.Texture;
  reflectMatrix: THREE.Matrix4;
  screenResolution: THREE.Vector2;
  sunDirection: THREE.Vector3;
  waterLevel: number;
  ripples: THREE.Vector4[];
  riverRockPos: THREE.Vector4[];
  riverRockFlow: THREE.Vector4[];
}

export async function createWaterMaterial(params: WaterMaterialParams): Promise<THREE.ShaderMaterial> {
  const {
    loader,
    heightTexture,
    flowWakeTexture,
    reflectionTexture,
    refractionTexture,
    reflectMatrix,
    screenResolution,
    sunDirection,
    waterLevel,
    ripples,
    riverRockPos,
    riverRockFlow,
  } = params;

  const normalMap = await loader.loadTexture(
    '/assets/textures/water/waternormals.jpg',
    { wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping },
    'Water normal map',
  );

  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: true,
    uniforms: {
      uTime: { value: 0 },
      uQualityTier: { value: 2 }, // 2=HIGH, 1=MEDIUM, 0=LOW
      uWaterLevel: { value: waterLevel },
      uWorldSize: { value: WORLD_SIZE },
      uHeightMap: { value: heightTexture },
      uFlowMap: { value: flowWakeTexture },
      uNormalMap: { value: normalMap },
      uReflectionMap: { value: reflectionTexture },
      uRefractionMap: { value: refractionTexture },
      uReflectMatrix: { value: reflectMatrix },
      uResolution: { value: screenResolution },
      uSunDir: { value: sunDirection.clone().normalize() },
      uSunColor: { value: new THREE.Color(0xffe1ad) },
      uSkyZenith: { value: new THREE.Color(0x3a6799) },
      uSkyHorizon: { value: new THREE.Color(0xf0cfa2) },
      uCanopyRefl: { value: new THREE.Color(0x1b2d1d) },
      uFogColor: { value: new THREE.Color(0xd4c8b4) },
      uFogDensity: { value: 0.0072 },
      uRipples: { value: ripples },
      uRiverRocks: { value: riverRockPos },
      uRiverRockFlows: { value: riverRockFlow },
    },
    vertexShader: `
      attribute float aBankDist;
      uniform float uTime;
      uniform mat4 uReflectMatrix;
      uniform vec4 uRiverRocks[${MAX_RIVER_ROCKS}];
      uniform vec4 uRiverRockFlows[${MAX_RIVER_ROCKS}];

      varying vec3 vWorldPos;
      varying vec2 vRiverUv;
      varying float vBankDist;
      varying vec3 vWaveNormal;
      varying float vWaveCrest;
      varying float vRockCrest;
      varying vec4 vReflectCoord;
      varying vec4 vScreenCoord;

      void addGerstner(
        vec2 p,
        vec2 dir,
        float steep,
        float k,
        float speed,
        float amp,
        inout vec3 disp,
        inout vec3 slopeGrad
      ) {
        float phase = dot(dir, p) * k - uTime * speed;
        float c = cos(phase);
        float s = sin(phase);
        float qa = steep * amp;
        disp.x += dir.x * qa * c;
        disp.z += dir.y * qa * c;
        disp.y += amp * s;
        float dYdPos = k * amp * c;
        slopeGrad.x += dir.x * dYdPos;
        slopeGrad.z += dir.y * dYdPos;
      }

      void main() {
        vRiverUv = uv;
        vBankDist = aBankDist;

        vec4 baseWorld = modelMatrix * vec4(position, 1.0);
        float midMask = smoothstep(0.0, 2.4, aBankDist);

        vec3 disp = vec3(0.0);
        vec3 slopeGrad = vec3(0.0);
        vec2 pXZ = baseWorld.xz;

        addGerstner(pXZ, normalize(vec2(0.92, -0.38)), 0.28, 1.45, 1.9, 0.022, disp, slopeGrad);
        addGerstner(pXZ, normalize(vec2(0.76,  0.65)), 0.24, 2.35, 2.4, 0.015, disp, slopeGrad);
        addGerstner(pXZ, normalize(vec2(0.97,  0.22)), 0.20, 3.90, 3.1, 0.009, disp, slopeGrad);
        addGerstner(pXZ, normalize(vec2(0.35, -0.94)), 0.16, 6.20, 3.8, 0.005, disp, slopeGrad);

        // Hydrodynamic rock-water 3D collision deformation (Bernoulli bow-wave surge, Venturi dip & Kelvin V-wake)
        float rockDispY = 0.0;
        vec2 rockSlopeXZ = vec2(0.0);
        float rockCrestBoost = 0.0;
        float rockDispMask = smoothstep(-0.2, 0.6, aBankDist);

        if (rockDispMask > 0.01) {
          for (int i = 0; i < ${MAX_RIVER_ROCKS}; i++) {
            vec4 rk = uRiverRocks[i];
            if (rk.z > 0.01) {
              vec2 dVec = pXZ - rk.xy;
              float dSq = dot(dVec, dVec);
              float maxR = rk.z * 4.5 + 1.5;
              if (dSq < maxR * maxR) {
                vec4 rf = uRiverRockFlows[i];
                vec2 fDir = rf.xy;
                vec2 perp = vec2(-fDir.y, fDir.x);
                float along = dot(dVec, fDir);
                float across = dot(dVec, perp);
                float absAcross = abs(across);
                float r = sqrt(max(dSq, 1e-4));
                float R = rk.z;

                // 1. Upstream Bernoulli stagnation bow-wave surge
                float bowSig = max(R * 0.58, 0.15);
                float bowMask = exp(-pow((r - R * 1.06) / bowSig, 2.0)) * smoothstep(R * 0.45, -R * 0.35, along);
                float bowRise = bowMask * (0.085 + 0.032 * sin(uTime * 4.8 - r * 6.5 + rf.w)) * rk.w;
                rockDispY += bowRise;
                float bowDeriv = clamp(-2.0 * (r - R * 1.06) / (bowSig * bowSig) * bowRise, -0.45, 0.45);
                rockSlopeXZ += (dVec / r) * bowDeriv;

                // 2. Lateral Venturi pinch drawdown alongside rock flanks
                float flankEnv = (1.0 - smoothstep(0.0, R * 0.9, abs(along)))
                               * exp(-pow((r - R * 1.35) / max(R * 0.65, 0.15), 2.0));
                rockDispY -= 0.022 * flankEnv * rk.w;

                // 3. Downstream standing Kelvin V-wake & leeward hydraulic boil
                if (along > 0.0 && along < R * 4.2) {
                  float alongFade = 1.0 - smoothstep(0.0, R * 4.2, along);
                  float coneW = R * 0.72 + along * 0.36;
                  float edgeDist = absAcross - coneW;
                  float kelvinEnv = exp(-abs(edgeDist) / max(R * 0.45, 0.12)) * alongFade;
                  float kelvinPhase = edgeDist * 5.5 - uTime * 4.2;
                  float kelvinWave = kelvinEnv * cos(kelvinPhase) * 0.032 * rk.w;

                  float boilEnv = exp(-(across * across) / max(R * R * 0.55, 0.1))
                                * alongFade * smoothstep(0.0, R * 0.45, along);
                  float leeBoil = boilEnv * sin(along * 4.5 - uTime * 5.8 + rf.w) * 0.028 * rk.w;

                  rockDispY += kelvinWave + leeBoil;
                  float armSign = across >= 0.0 ? 1.0 : -1.0;
                  rockSlopeXZ += (perp * armSign - fDir * 0.36) * (-kelvinEnv * sin(kelvinPhase) * 0.16);
                  rockSlopeXZ += fDir * (boilEnv * cos(along * 4.5 - uTime * 5.8 + rf.w) * 0.12);
                  rockCrestBoost += (bowRise + max(kelvinWave, 0.0) + max(leeBoil, 0.0)) * 7.5;
                } else {
                  rockCrestBoost += bowRise * 7.5;
                }
              }
            }
          }
        }

        vec3 worldP = baseWorld.xyz + disp * midMask + vec3(0.0, rockDispY * rockDispMask, 0.0);
        slopeGrad.xz = slopeGrad.xz * midMask + rockSlopeXZ * rockDispMask;
        vWaveNormal = normalize(vec3(-slopeGrad.x, 1.0, -slopeGrad.z));
        vWaveCrest = clamp((disp.y / 0.032) * midMask, 0.0, 1.0);
        vRockCrest = clamp(rockCrestBoost * rockDispMask, 0.0, 1.0);
        vWorldPos = worldP;

        vReflectCoord = uReflectMatrix * vec4(worldP, 1.0);
        vec4 clipPos = projectionMatrix * viewMatrix * vec4(worldP, 1.0);
        vScreenCoord = clipPos;
        gl_Position = clipPos;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uQualityTier;
      uniform float uWaterLevel;
      uniform float uWorldSize;
      uniform sampler2D uHeightMap;
      uniform sampler2D uFlowMap;
      uniform sampler2D uNormalMap;
      uniform sampler2D uReflectionMap;
      uniform sampler2D uRefractionMap;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSkyZenith;
      uniform vec3 uSkyHorizon;
      uniform vec3 uCanopyRefl;
      uniform vec3 uFogColor;
      uniform float uFogDensity;
      uniform vec4 uRipples[8];
      uniform vec4 uRiverRocks[${MAX_RIVER_ROCKS}];
      uniform vec4 uRiverRockFlows[${MAX_RIVER_ROCKS}];

      varying vec3 vWorldPos;
      varying vec2 vRiverUv;
      varying float vBankDist;
      varying vec3 vWaveNormal;
      varying float vWaveCrest;
      varying float vRockCrest;
      varying vec4 vReflectCoord;
      varying vec4 vScreenCoord;

      float hash21(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float noise2D(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float fbmFoam(vec2 p) {
        float v = noise2D(p) * 0.62;
        v += noise2D(p * 2.13 + vec2(4.1, 1.7)) * 0.38;
        return v;
      }

      void main() {
        // 1. World-space heightmap depth & flow/wake lookup
        vec2 mapUv = clamp((vWorldPos.xz + uWorldSize * 0.5) / uWorldSize, 0.0, 1.0);
        float terrainY = texture2D(uHeightMap, mapUv).r;
        float depth = uWaterLevel - terrainY;
        if (depth <= 0.002) discard;

        vec4 flowSample = texture2D(uFlowMap, mapUv);
        vec2 flowDir = normalize(flowSample.rg * 2.0 - 1.0 + vec2(1e-4, 0.0));
        float flowSpeed = flowSample.b;
        float rockWake = flowSample.a;

        vec3 viewVec = cameraPosition - vWorldPos;
        float viewDist = length(viewVec);
        vec3 V = viewVec / max(viewDist, 0.0001);
        vec3 L = normalize(uSunDir);

        // 1b. High-resolution analytical rock collision physics (compression ripples, Kelvin V-wake, Von Karman eddies)
        vec2 rockNormalDelta = vec2(0.0);
        vec2 rockSwirlAdv = vec2(0.0);
        float impactCollar = 0.0;
        float flankShear = 0.0;
        float eddyPlume = 0.0;
        float airEntrain = 0.0;

        if (uQualityTier > 0.5) {
          for (int i = 0; i < ${MAX_RIVER_ROCKS}; i++) {
            vec4 rk = uRiverRocks[i];
            if (rk.z > 0.01) {
              vec2 dVec = vWorldPos.xz - rk.xy;
              float dSq = dot(dVec, dVec);
              float maxR = rk.z * 4.5 + 1.5;
              if (dSq < maxR * maxR) {
                vec4 rf = uRiverRockFlows[i];
                vec2 fDir = rf.xy;
                vec2 perp = vec2(-fDir.y, fDir.x);
                float along = dot(dVec, fDir);
                float across = dot(dVec, perp);
                float absAcross = abs(across);
                float r = sqrt(max(dSq, 1e-4));
                float R = rk.z;

                // A. Upstream standing compression ripples & impact foam collar
                if (along < R * 0.45 && r < R * 2.6) {
                  float upMask = smoothstep(R * 0.45, -R * 0.25, along) * (1.0 - smoothstep(R * 0.95, R * 2.6, r));
                  float compWave = sin((r - R) * 19.0 + uTime * 5.2 + rf.w);
                  rockNormalDelta += (dVec / r) * compWave * upMask * 0.36;

                  float cBand = (1.0 - smoothstep(R * 0.82, R * 1.42, r)) * smoothstep(R * 0.55, R * 0.85, r);
                  float pulse = 0.78 + 0.22 * sin(uTime * 6.0 - r * 7.5 + rf.w);
                  impactCollar = max(impactCollar, cBand * smoothstep(R * 0.40, -R * 0.15, along) * pulse * 0.95);
                  airEntrain = max(airEntrain, upMask * 0.55);
                }

                // B. Flank Venturi shear foam (intensifies in narrow gaps between rocks)
                float sideBand = (1.0 - smoothstep(R * 0.88, R * 1.65, r)) * (1.0 - smoothstep(0.0, R * 1.05, abs(along)));
                float venturiBoost = smoothstep(0.55, 0.90, flowSpeed);
                flankShear = max(flankShear, sideBand * (0.58 + 0.42 * venturiBoost));
                airEntrain = max(airEntrain, sideBand * (0.45 + 0.35 * venturiBoost));

                // C. Diverging Kelvin V-wake wavelets & Von Karman swirling eddies
                if (along > 0.0 && along < R * 4.2) {
                  float alongFade = 1.0 - smoothstep(0.0, R * 4.2, along);
                  float coneW = R * 0.72 + along * 0.36;
                  float edgeDist = absAcross - coneW;
                  float armMask = exp(-abs(edgeDist) / max(R * 0.42, 0.12)) * alongFade;
                  float armWave = sin(edgeDist * 15.0 - uTime * 6.4 + rf.w);
                  vec2 armDir = normalize(perp * (across >= 0.0 ? 1.0 : -1.0) - fDir * 0.36);
                  rockNormalDelta += armDir * armWave * armMask * 0.34;

                  float leeMask = (1.0 - smoothstep(coneW * 0.35, coneW * 1.15, absAcross))
                                * alongFade * smoothstep(R * 0.25, R * 0.75, along);
                  float vort = sin(along * 2.6 - uTime * 3.6 + rf.w);
                  vec2 swirlDir = normalize(perp * vort - fDir * (across / max(R, 0.2)) * 0.45 + vec2(1e-4, 0.0));
                  rockSwirlAdv += swirlDir * leeMask * 0.28;
                  rockNormalDelta += swirlDir * cos(along * 4.8 - uTime * 5.2 + rf.w) * leeMask * 0.26;

                  eddyPlume = max(eddyPlume, max(armMask * 0.80, leeMask * (0.55 + 0.28 * abs(vort))));
                  airEntrain = max(airEntrain, max(armMask * 0.45, leeMask * 0.72));
                }
              }
            }
          }
        }

        // 2. Dual-phase UV flowmap advection (waves follow river curvature and rock eddies)
        float phase0 = fract(uTime * 0.24);
        float phase1 = fract(uTime * 0.24 + 0.5);
        float flowBlend = abs(2.0 * phase0 - 1.0);
        float advScale = mix(0.65, 2.45, flowSpeed);
        vec2 flowAdv0 = -flowDir * (phase0 * 0.85 * advScale) + rockSwirlAdv * 0.65;
        vec2 flowAdv1 = -flowDir * (phase1 * 0.85 * advScale) - rockSwirlAdv * 0.65;

        vec2 baseUv1 = vWorldPos.xz * 0.14;
        vec3 nA = texture2D(uNormalMap, baseUv1 + flowAdv0).xzy * 2.0 - 1.0;
        vec3 nB = texture2D(uNormalMap, baseUv1 + flowAdv1 + vec2(0.37, 0.71)).xzy * 2.0 - 1.0;
        vec3 flowNorm = mix(nA, nB, flowBlend);

        if (uQualityTier > 0.5) {
          vec2 baseUv2 = vec2(
            vWorldPos.x * 0.24 - vWorldPos.z * 0.14,
            vWorldPos.x * 0.14 + vWorldPos.z * 0.24
          );
          vec3 dA = texture2D(uNormalMap, baseUv2 + flowAdv0 * 1.45).xzy * 2.0 - 1.0;
          vec3 dB = texture2D(uNormalMap, baseUv2 + flowAdv1 * 1.45 + vec2(0.63, 0.19)).xzy * 2.0 - 1.0;
          flowNorm = flowNorm * 0.62 + mix(dA, dB, flowBlend) * 0.38;
        }

        // Extra turbulent micro-chatter around rock wakes & rapids
        float wakeChop = max(rockWake, airEntrain * 0.85) * 0.50;
        vec3 capWave = vec3(
          cos(vWorldPos.x * 2.3 + vWorldPos.z * 1.4 - uTime * 2.8) * (0.14 + wakeChop),
          0.0,
          sin(vWorldPos.z * 2.6 - vWorldPos.x * 1.2 - uTime * 3.1) * (0.14 + wakeChop)
        );

        float normalStrength = mix(0.45, 0.92, smoothstep(0.02, 0.35, depth));
        vec3 N = normalize(vec3(
          vWaveNormal.x * 2.1 + (flowNorm.x + capWave.x) * normalStrength + rockNormalDelta.x,
          1.95,
          vWaveNormal.z * 2.1 + (flowNorm.z + capWave.z) * normalStrength + rockNormalDelta.y
        ));

        // 3. Dispersive multi-crest drinking & disturbance ripples
        if (uQualityTier > 0.5) {
          for (int i = 0; i < 8; i++) {
            vec4 rip = uRipples[i];
            float age = uTime - rip.z;
            if (age > 0.0 && age < 4.5 && rip.w > 0.0) {
              vec2 dVec = vWorldPos.xz - rip.xy;
              float r = length(dVec);
              float front = age * 1.45;
              float waveEnv = exp(-abs(r - front) * 2.0) * exp(-age * 0.72) * rip.w;
              float innerEnv = exp(-abs(r - front * 0.62) * 2.6) * exp(-age * 0.95) * rip.w * 0.55;
              float totalEnv = waveEnv + innerEnv;
              if (r > 0.01 && totalEnv > 0.002) {
                float ring = sin((r - front) * 20.0) * waveEnv + sin((r - front * 0.62) * 26.0) * innerEnv;
                vec2 dirXZ = dVec / r;
                N.xz += dirXZ * ring * 0.42;
                N = normalize(N);
              }
            }
          }
        }

        // 4. Physically accurate Schlick Fresnel
        float NoV = clamp(dot(N, V), 0.0, 1.0);
        float fresnel = clamp(0.025 + 0.975 * pow(1.0 - NoV, 5.0), 0.025, 0.94);

        // 5. Screen-space riverbed refraction + Beer-Lambert spectral absorption + caustics
        vec3 extinction = exp(-depth * vec3(1.85, 0.72, 0.56));
        vec3 deepBody = vec3(0.014, 0.052, 0.060);
        vec3 shallowFallback = vec3(0.075, 0.145, 0.115);

        vec3 refractedBed = shallowFallback;
        if (uQualityTier > 0.5 && vScreenCoord.w > 0.01) {
          vec2 screenUv = (vScreenCoord.xy / vScreenCoord.w) * 0.5 + 0.5;
          float refractScale = clamp(depth * 0.055, 0.0, 0.028);
          vec2 refractUv = clamp(
            screenUv + vec2(N.x * refractScale, (N.z - abs(N.z) * 0.35) * refractScale),
            0.002,
            0.998
          );
          refractedBed = texture2D(uRefractionMap, refractUv).rgb;
        } else {
          refractedBed = mix(shallowFallback, deepBody, 1.0 - extinction.g);
        }

        // Animated dual-layer sunlit caustics projected onto visible riverbed
        if (depth < 1.35) {
          vec2 causticP = vWorldPos.xz - flowDir * (uTime * 0.35 * flowSpeed);
          float c1 = noise2D(causticP * 2.1 + vec2(uTime * 0.38, -uTime * 0.29));
          float c2 = noise2D(causticP * 3.5 + vec2(-uTime * 0.31, uTime * 0.44));
          float caustic = pow(clamp(1.0 - abs(c1 - c2) * 3.4, 0.0, 1.0), 2.8);
          float depthMask = smoothstep(0.03, 0.18, depth) * (1.0 - smoothstep(0.35, 1.35, depth));
          refractedBed += uSunColor * caustic * depthMask * 0.24;
        }

        vec3 underwater = mix(deepBody, refractedBed, extinction);
        float totalAir = clamp(max(airEntrain, rockWake * 0.42), 0.0, 0.85);
        vec3 aeratedCol = vec3(0.32, 0.56, 0.58);
        underwater = mix(underwater, aeratedCol, totalAir * 0.58);

        // 6. Planar reflection (HIGH/MEDIUM) + fallback procedural reflection (LOW)
        vec3 R = reflect(-V, N);
        float rY = clamp(R.y, 0.0, 1.0);
        vec3 procRefl = mix(
          mix(uCanopyRefl * 1.45, uSkyHorizon * 0.62, 0.52),
          uSkyZenith * 0.85,
          pow(rY, 0.55)
        );

        vec3 reflCol = procRefl;
        if (uQualityTier > 0.5 && vReflectCoord.w > 0.01) {
          vec2 projUv = vReflectCoord.xy / vReflectCoord.w;
          vec2 reflDistort = N.xz * vec2(0.052, 0.038) * clamp(viewDist * 0.04, 0.35, 1.0);
          vec2 reflUv = clamp(projUv + reflDistort, 0.003, 0.997);
          vec3 planarCol = texture2D(uReflectionMap, reflUv).rgb;
          float edgeFade = smoothstep(0.0, 0.06, projUv.x) * (1.0 - smoothstep(0.94, 1.0, projUv.x))
                         * smoothstep(0.0, 0.06, projUv.y) * (1.0 - smoothstep(0.94, 1.0, projUv.y));
          reflCol = mix(procRefl, planarCol, edgeFade);
        } else {
          float sunReflDot = max(dot(R, L), 0.0);
          reflCol += uSunColor * pow(sunReflDot, 64.0) * 0.22;
        }

        // 7. Dual-lobe sun specular glitter + warm sheen
        vec3 H = normalize(L + V);
        float NoH = max(dot(N, H), 0.0);
        float glitter = pow(NoH, 1200.0) * 2.2;
        float sheen = pow(NoH, 140.0) * 0.22;
        vec3 sunSpec = uSunColor * (glitter + sheen);

        vec3 waterCol = mix(underwater, reflCol, fresnel) + sunSpec;

        // 8. Multi-layered collision & advected cellular whitewater foam
        vec2 perpFlow = vec2(-flowDir.y, flowDir.x);
        vec2 streakCoord = vec2(dot(vWorldPos.xz, perpFlow) * 5.2, dot(vWorldPos.xz, flowDir) * 2.1);
        vec2 foamAdv = streakCoord + rockSwirlAdv * 3.2 - vec2(0.0, uTime * 1.55 * max(flowSpeed, 0.4));
        float fMacro = fbmFoam(foamAdv);
        float fMicro = noise2D(vWorldPos.xz * 12.5 - flowDir * (uTime * 1.1) + rockSwirlAdv * 2.4);
        float lacyFoam = smoothstep(0.42, 0.80, fMacro * 0.65 + fMicro * 0.35);

        float wakeMask = smoothstep(0.18, 0.85, rockWake) * smoothstep(0.32, 0.78, fMacro * 0.6 + rockWake * 0.55);
        float collarLace = smoothstep(0.24, 0.76, fMacro * 0.45 + fMicro * 0.55);
        float rockCollisionFoam = max(
          impactCollar * (0.34 + 0.66 * collarLace),
          max(flankShear * lacyFoam * 0.92, eddyPlume * lacyFoam * 0.78)
        );
        float shoreWave = 0.025 * sin(uTime * 2.2 + vWorldPos.x * 1.4 - vWorldPos.z * 1.1);
        float shoreZone = 1.0 - smoothstep(0.015, 0.22 + shoreWave, depth);
        float shoreFoam = shoreZone * lacyFoam * 0.42;
        float crestFoam = smoothstep(0.68, 1.0, max(vWaveCrest, vRockCrest)) * lacyFoam * 0.34;

        float totalFoam = clamp(max(rockCollisionFoam, wakeMask * 0.72) + shoreFoam + crestFoam, 0.0, 0.84);
        vec3 foamLit = mix(vec3(0.70, 0.75, 0.76), vec3(0.96, 0.95, 0.90), clamp(uSunDir.y * 1.6 + 0.45, 0.0, 1.0));
        waterCol = mix(waterCol, foamLit, totalFoam);

        // 9. Clean alpha fade at dry shoreline (depth -> 0)
        float edgeAlpha = smoothstep(0.0, 0.09, depth);
        float bodyAlpha = mix(0.84, 0.98, clamp(1.0 - extinction.r * 0.7, 0.0, 1.0));
        float alpha = clamp(max(edgeAlpha * bodyAlpha, totalFoam * 0.92 * smoothstep(0.0, 0.03, depth)), 0.0, 0.98);

        // 10. Height-based valley mist & directional solar in-scattering (matches HeightFog.ts)
        float distFog = 1.0 - exp(-uFogDensity * uFogDensity * viewDist * viewDist);
        float mistNoise = 0.86 + 0.14 * sin(vWorldPos.x * 0.055 + vWorldPos.z * 0.032) * cos(vWorldPos.z * 0.048 - vWorldPos.x * 0.025);
        float hDecay = exp(-max(vWorldPos.y - 0.55, 0.0) * 0.17);
        float mistDist = 1.0 - exp(-max(viewDist - 11.0, 0.0) * 0.017);
        float valleyMist = clamp(mistDist * hDecay * 0.68 * mistNoise, 0.0, 0.78);
        float totalFog = clamp(1.0 - (1.0 - distFog) * (1.0 - valleyMist), 0.0, 0.95);

        vec3 fogRayDir = normalize(vWorldPos - cameraPosition);
        float fogSunAmt = max(dot(fogRayDir, L), 0.0);
        vec3 coolMist = uFogColor * vec3(0.85, 0.91, 1.03);
        vec3 warmMist = vec3(1.12, 0.88, 0.58);
        vec3 finalFogCol = mix(coolMist, warmMist, pow(fogSunAmt, 3.0));
        waterCol = mix(waterCol, finalFogCol, totalFog);

        gl_FragColor = vec4(waterCol, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}
