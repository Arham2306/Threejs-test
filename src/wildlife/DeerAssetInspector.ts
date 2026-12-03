import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { AssetLoader } from '../core/AssetLoader';
import type { DeerSpecies } from '../core/types';
import { WORLD_SIZE } from '../world/RiverSystem';

export interface DeerPrototype {
  species: DeerSpecies;
  gltf: GLTF;
  /** Uniform scale to reach realistic shoulder/body dimensions */
  baseScale: number;
  /** Rotation around Y needed so the deer faces +Z */
  forwardYawOffset: number;
  /** Vertical shift after scaling so lowest hoof vertex sits at y = 0 */
  groundOffsetY: number;
}

export interface DeerInstanceRig {
  root: THREE.Group;
  modelWrap: THREE.Group;
  animations: THREE.AnimationClip[];
  bones: {
    body: THREE.Bone | null;
    neck1: THREE.Bone | null;
    neck2: THREE.Bone | null;
    neck3: THREE.Bone | null;
    head: THREE.Bone | null;
  };
}

let cachedFurPack: THREE.DataTexture | null = null;
let cachedFallbackWhite: THREE.DataTexture | null = null;

function getFallbackWhiteTex(): THREE.DataTexture {
  if (!cachedFallbackWhite) {
    cachedFallbackWhite = new THREE.DataTexture(
      new Uint8Array([255, 255, 255, 255]),
      1,
      1,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    cachedFallbackWhite.needsUpdate = true;
  }
  return cachedFallbackWhite;
}

/**
 * Generates a tileable 512x512 RGBA fur-pack texture (working without mesh UVs via triplanar projection):
 * R = directional hair-strand luminance, G = micro-roughness, B/A = hair slope normal offset.
 */
function getFurPackTexture(): THREE.DataTexture {
  if (cachedFurPack) return cachedFurPack;

  const size = 512;
  const data = new Uint8Array(size * size * 4);

  let seed = 42917;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  // Start with warm mid-tone coat base & neutral slope
  for (let i = 0; i < size * size; i++) {
    const baseNoise = 205 + Math.floor((rand() - 0.5) * 32);
    data[i * 4] = THREE.MathUtils.clamp(baseNoise, 165, 248);
    data[i * 4 + 1] = 195 + Math.floor((rand() - 0.5) * 40);
    data[i * 4 + 2] = 128;
    data[i * 4 + 3] = 128;
  }

  // Paint thousands of short overlapping directional fur hairs wrapping tileably
  const strokeCount = 11000;
  for (let i = 0; i < strokeCount; i++) {
    const x0 = Math.floor(rand() * size);
    const y0 = Math.floor(rand() * size);
    const len = 6 + Math.floor(rand() * 14);
    const tiltX = (rand() - 0.5) * 0.35;
    const isLightHair = rand() > 0.42;
    const lum = isLightHair ? 228 + Math.floor(rand() * 27) : 168 + Math.floor(rand() * 34);
    const rough = isLightHair ? 168 + Math.floor(rand() * 32) : 205 + Math.floor(rand() * 38);
    const nx = Math.floor(128 + (rand() - 0.5) * 84);
    const ny = Math.floor(128 + (rand() - 0.5) * 56);

    for (let step = 0; step < len; step++) {
      const px = ((Math.round(x0 + step * tiltX) % size) + size) % size;
      const py = ((y0 + step) % size + size) % size;
      const idx = (py * size + px) * 4;
      data[idx] = lum;
      data[idx + 1] = rough;
      data[idx + 2] = nx;
      data[idx + 3] = ny;
    }
  }

  cachedFurPack = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  cachedFurPack.wrapS = THREE.RepeatWrapping;
  cachedFurPack.wrapT = THREE.RepeatWrapping;
  cachedFurPack.minFilter = THREE.LinearFilter;
  cachedFurPack.magFilter = THREE.LinearFilter;
  cachedFurPack.anisotropy = 4;
  cachedFurPack.needsUpdate = true;
  return cachedFurPack;
}

export class DeerAssetInspector {
  private readonly prototypes = new Map<DeerSpecies, DeerPrototype>();

  public async preload(loader: AssetLoader): Promise<void> {
    const [doeGltf, stagGltf] = await Promise.all([
      loader.loadGLTF('/assets/models/deer/Deer.glb', 'Doe wildlife model'),
      loader.loadGLTF('/assets/models/deer/Stag.glb', 'Stag wildlife model'),
    ]);

    this.prototypes.set('doe', this.inspectPrototype('doe', doeGltf, 1.40));
    this.prototypes.set('stag', this.inspectPrototype('stag', stagGltf, 1.76));
  }

  private inspectPrototype(species: DeerSpecies, gltf: GLTF, targetTotalHeight: number): DeerPrototype {
    const probe = SkeletonUtils.clone(gltf.scene);
    probe.updateMatrixWorld(true);

    // Measure neutral pose bounding box
    const box = new THREE.Box3().setFromObject(probe);
    const size = new THREE.Vector3();
    box.getSize(size);
    const baseScale = targetTotalHeight / Math.max(size.y, 0.01);

    // Verify forward orientation by comparing Head bone vs Body bone world Z
    let headBone: THREE.Bone | null = null;
    let bodyBone: THREE.Bone | null = null;
    probe.traverse((obj) => {
      if ((obj as THREE.Bone).isBone) {
        if (obj.name === 'Head') headBone = obj as THREE.Bone;
        if (obj.name === 'Body') bodyBone = obj as THREE.Bone;
      }
    });

    let forwardYawOffset = 0;
    if (headBone && bodyBone) {
      const hPos = new THREE.Vector3();
      const bPos = new THREE.Vector3();
      (headBone as THREE.Bone).getWorldPosition(hPos);
      (bodyBone as THREE.Bone).getWorldPosition(bPos);
      const dz = hPos.z - bPos.z;
      const dx = hPos.x - bPos.x;
      if (Math.abs(dx) > Math.abs(dz)) {
        forwardYawOffset = dx > 0 ? -Math.PI / 2 : Math.PI / 2;
      } else {
        forwardYawOffset = dz < 0 ? Math.PI : 0;
      }
    }

    const groundOffsetY = -box.min.y * baseScale;
    console.log(
      `[DeerInspector] ${species}: rawSize=(${size.x.toFixed(2)}, ${size.y.toFixed(2)}, ${size.z.toFixed(2)}), scale=${baseScale.toFixed(3)}, yawOffset=${forwardYawOffset.toFixed(2)}, groundOffsetY=${groundOffsetY.toFixed(3)}, clips=${gltf.animations.length}`,
    );

    return {
      species,
      gltf,
      baseScale,
      forwardYawOffset,
      groundOffsetY,
    };
  }

  private injectDeerCoatShader(
    mat: THREE.MeshStandardMaterial,
    opts: {
      furTex: THREE.Texture;
      aoTex: THREE.Texture;
      sunDirection: THREE.Vector3;
      bindMin: THREE.Vector3;
      bindSize: THREE.Vector3;
      species: DeerSpecies;
      isRuff: boolean;
    },
  ): void {
    const flectStrength = opts.isRuff ? 0.08 : opts.species === 'doe' ? 0.34 : 0.18;
    const dorsalStrength = opts.isRuff ? 0.14 : 0.36;

    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uFurPackTex = { value: opts.furTex };
      shader.uniforms.uCanopyAoMap = { value: opts.aoTex };
      shader.uniforms.uSunDir = { value: opts.sunDirection.clone().normalize() };
      shader.uniforms.uBindMin = { value: opts.bindMin.clone() };
      shader.uniforms.uBindSize = { value: opts.bindSize.clone() };
      shader.uniforms.uWorldSize = { value: WORLD_SIZE };

      shader.vertexShader =
        `
        uniform float uWorldSize;
        uniform sampler2D uCanopyAoMap;
        varying vec3 vBindPos;
        varying vec3 vBindNorm;
        varying vec3 vDeerWorldPos;
        varying float vDeerCanopyAo;
        varying vec3 vViewTanX;
        varying vec3 vViewTanY;
        ` + shader.vertexShader;

      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vBindPos = position;
        vBindNorm = normalize(normal);
        vViewTanX = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));
        vViewTanY = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
        `,
      );

      shader.vertexShader = shader.vertexShader.replace(
        '#include <worldpos_vertex>',
        `
        #include <worldpos_vertex>
        vec4 dWp = modelMatrix * vec4(transformed, 1.0);
        vDeerWorldPos = dWp.xyz;
        vec2 dAoUv = clamp((dWp.xz + uWorldSize * 0.5) / uWorldSize, 0.0, 1.0);
        vDeerCanopyAo = texture2D(uCanopyAoMap, dAoUv).r;
        `,
      );

      shader.fragmentShader =
        `
        uniform sampler2D uFurPackTex;
        uniform vec3 uSunDir;
        uniform vec3 uBindMin;
        uniform vec3 uBindSize;
        varying vec3 vBindPos;
        varying vec3 vBindNorm;
        varying vec3 vDeerWorldPos;
        varying float vDeerCanopyAo;
        varying vec3 vViewTanX;
        varying vec3 vViewTanY;
        ` + shader.fragmentShader;

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
        #include <map_fragment>
        // Normalized bind-pose coordinates: Z is hooves->spine/head in Deer.glb & Stag.glb
        vec3 nb = clamp((vBindPos - uBindMin) / max(uBindSize, vec3(1e-4)), 0.0, 1.0);
        vec3 triW = pow(abs(vBindNorm), vec3(4.0));
        triW /= max(triW.x + triW.y + triW.z, 0.0001);

        vec3 furCoords = nb * 6.8;
        vec4 fYZ = texture2D(uFurPackTex, furCoords.yz);
        vec4 fXZ = texture2D(uFurPackTex, furCoords.xz);
        vec4 fXY = texture2D(uFurPackTex, furCoords.xy);
        vec4 furPack = fYZ * triW.x + fXZ * triW.y + fXY * triW.z;

        float strandLum = furPack.r;
        float furRough = furPack.g;
        vec2 furSlope = (furPack.ba - 0.5) * 2.0;

        // Anatomical coat variation: dorsal spine ridge, warm underbelly countershading, lower-leg socks
        float dorsal = smoothstep(0.56, 0.90, nb.z) * smoothstep(0.20, 0.78, vBindNorm.z);
        float belly = smoothstep(0.55, 0.25, nb.z) * smoothstep(0.08, -0.52, vBindNorm.z);
        float legSocks = smoothstep(0.26, 0.04, nb.z) * (1.0 - belly);

        // Subtle delicate guard-hair mottling & woodland flecking on upper flanks
        vec2 fleckCell = floor(nb.yz * vec2(18.0, 14.0));
        float fleckRand = fract(sin(dot(fleckCell, vec2(127.1, 311.7))) * 43758.5453);
        vec2 fleckOff = fract(nb.yz * vec2(18.0, 14.0)) - 0.5;
        float fleckDot = (1.0 - smoothstep(0.12, 0.34, length(fleckOff))) * step(0.76, fleckRand);
        float flankBand = smoothstep(0.46, 0.62, nb.z) * (1.0 - smoothstep(0.74, 0.88, nb.z)) * abs(vBindNorm.x);

        diffuseColor.rgb *= mix(1.0, 0.68, dorsal * ${dorsalStrength.toFixed(2)});
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.34, 0.24), belly * 0.42);
        diffuseColor.rgb *= mix(1.0, 0.58, legSocks * 0.55);
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 1.48 + vec3(0.06, 0.045, 0.02), fleckDot * flankBand * ${flectStrength.toFixed(2)});
        diffuseColor.rgb *= mix(0.84, 1.12, strandLum);
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `
        float roughnessFactor = clamp(0.72 + furRough * 0.24, 0.70, 0.96);
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        `
        #include <normal_fragment_maps>
        normal = normalize(normal + vViewTanX * furSlope.x * 0.14 + vViewTanY * furSlope.y * 0.14);
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_fragment_end>',
        `
        #include <lights_fragment_end>
        reflectedLight.indirectDiffuse *= vDeerCanopyAo;
        reflectedLight.directDiffuse *= mix(0.62, 1.05, vDeerCanopyAo);

        vec3 dV = normalize(cameraPosition - vDeerWorldPos);
        float rim = pow(1.0 - clamp(dot(normal, dV), 0.0, 1.0), 2.8);
        float sunWrap = clamp(dot(normal, uSunDir) * 0.5 + 0.5, 0.15, 1.0);
        float backRim = pow(clamp(dot(-dV, uSunDir), 0.0, 1.0), 2.2);
        vec3 fuzzCol = mix(vec3(0.42, 0.50, 0.58), vec3(1.18, 0.88, 0.50), clamp(sunWrap * 0.6 + backRim * 0.75, 0.0, 1.0));
        reflectedLight.directDiffuse += diffuseColor.rgb * fuzzCol * rim * (0.45 + 0.55 * backRim) * vDeerCanopyAo;
        `,
      );
    };

    mat.customProgramCacheKey = () => `deer-coat-fur-v1-${opts.species}-${opts.isRuff ? 'r' : 'b'}`;
  }

  private injectAntlerBoneShader(
    mat: THREE.MeshStandardMaterial,
    opts: {
      furTex: THREE.Texture;
      aoTex: THREE.Texture;
      bindMin: THREE.Vector3;
      bindSize: THREE.Vector3;
    },
  ): void {
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uFurPackTex = { value: opts.furTex };
      shader.uniforms.uCanopyAoMap = { value: opts.aoTex };
      shader.uniforms.uBindMin = { value: opts.bindMin.clone() };
      shader.uniforms.uBindSize = { value: opts.bindSize.clone() };
      shader.uniforms.uWorldSize = { value: WORLD_SIZE };

      shader.vertexShader =
        `
        uniform float uWorldSize;
        uniform sampler2D uCanopyAoMap;
        varying vec3 vAntlerBindPos;
        varying float vDeerCanopyAo;
        ` + shader.vertexShader;

      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vAntlerBindPos = position;
        `,
      );

      shader.vertexShader = shader.vertexShader.replace(
        '#include <worldpos_vertex>',
        `
        #include <worldpos_vertex>
        vec4 aWp = modelMatrix * vec4(transformed, 1.0);
        vec2 aAoUv = clamp((aWp.xz + uWorldSize * 0.5) / uWorldSize, 0.0, 1.0);
        vDeerCanopyAo = texture2D(uCanopyAoMap, aAoUv).r;
        `,
      );

      shader.fragmentShader =
        `
        uniform sampler2D uFurPackTex;
        uniform vec3 uBindMin;
        uniform vec3 uBindSize;
        varying vec3 vAntlerBindPos;
        varying float vDeerCanopyAo;
        ` + shader.fragmentShader;

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
        #include <map_fragment>
        // Stag_Horns bounds have Y as base-to-tine-tip axis
        vec3 anb = clamp((vAntlerBindPos - uBindMin) / max(uBindSize, vec3(1e-4)), 0.0, 1.0);
        float grain = texture2D(uFurPackTex, anb.xy * 8.0).r;
        vec3 baseBurr = vec3(0.24, 0.18, 0.12);
        vec3 midBeam = vec3(0.46, 0.39, 0.28);
        vec3 ivoryTip = vec3(0.76, 0.70, 0.56);
        vec3 boneCol = mix(baseBurr, midBeam, smoothstep(0.05, 0.45, anb.y));
        boneCol = mix(boneCol, ivoryTip, smoothstep(0.55, 0.96, anb.y));
        diffuseColor.rgb = boneCol * mix(0.84, 1.10, grain);
        float tipPolished = smoothstep(0.45, 0.95, anb.y);
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `
        float roughnessFactor = mix(0.84, 0.50, tipPolished);
        `,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_fragment_end>',
        `
        #include <lights_fragment_end>
        reflectedLight.indirectDiffuse *= vDeerCanopyAo;
        reflectedLight.directDiffuse *= mix(0.65, 1.04, vDeerCanopyAo);
        `,
      );
    };

    mat.customProgramCacheKey = () => 'deer-antler-bone-v1';
  }

  public instantiate(
    species: DeerSpecies,
    coatVariant: number,
    sunDirection = new THREE.Vector3(0.68, 0.31, -0.66).normalize(),
    canopyAoTexture?: THREE.DataTexture,
  ): DeerInstanceRig {
    const proto = this.prototypes.get(species);
    if (!proto) throw new Error(`Prototype not loaded for ${species}`);

    const cloned = SkeletonUtils.clone(proto.gltf.scene);
    const furTex = getFurPackTexture();
    const aoTex = canopyAoTexture ?? getFallbackWhiteTex();

    // Per-individual natural coat warmth/lightness variation
    const coatHueShift = (coatVariant - 0.5) * 0.025;
    const coatLightShift = (coatVariant - 0.5) * 0.08;

    cloned.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = true;
      obj.receiveShadow = true;
      obj.frustumCulled = false; // animated SkinnedMeshes can extend beyond bind-pose bounds

      // Weld split flat-shaded vertices & recompute smooth organic normals while keeping skin weights
      if (obj.geometry) {
        const g = obj.geometry.clone();
        g.deleteAttribute('normal');
        const welded = mergeVertices(g, 1e-4);
        welded.computeVertexNormals();
        welded.computeBoundingBox();
        obj.geometry = welded;
        g.dispose();
      }

      const bbox = obj.geometry.boundingBox;
      const bindMin = bbox ? bbox.min.clone() : new THREE.Vector3(-0.01, -0.03, 0);
      const bindSize = bbox ? bbox.getSize(new THREE.Vector3()) : new THREE.Vector3(0.02, 0.05, 0.04);
      const isHornMesh = obj.name.toLowerCase().includes('horn');

      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      const upgraded = mats.map((m) => {
        if (!(m instanceof THREE.MeshStandardMaterial)) return m;
        const mat = m.clone();
        const name = (mat.name || '').toLowerCase();

        if (isHornMesh) {
          mat.color.setHex(0xffffff);
          mat.roughness = 0.65;
          mat.metalness = 0.0;
          this.injectAntlerBoneShader(mat, { furTex, aoTex, bindMin, bindSize });
        } else if (name.includes('eye_black') || name.includes('material.011')) {
          mat.color.setHex(0x080707);
          mat.roughness = 0.06;
          mat.metalness = 0.12;
          mat.envMapIntensity = 1.8;
        } else if (name.includes('eye_lighter')) {
          mat.color.setHex(0x6b3c1b);
          mat.roughness = 0.14;
          mat.metalness = 0.05;
          mat.envMapIntensity = 1.3;
        } else if (name.includes('hoov') || (species === 'stag' && name.includes('material.001'))) {
          mat.color.setHex(0x26201c);
          mat.roughness = 0.48;
          mat.metalness = 0.04;
        } else {
          // Coat & neck ruff fur materials
          const isRuff = name.includes('main_light') || (species === 'stag' && name.includes('material.003'));
          if (species === 'stag' && name.includes('material.003')) {
            mat.color.setHex(0x8e795e); // grizzled taupe-buff stag neck ruff
          } else if (name.includes('main_light')) {
            mat.color.setHex(0xcab79a); // soft warm buff chest/rump accent
          } else if (name === 'main' || name === 'material') {
            mat.color.setHex(species === 'stag' ? 0x7d4f2e : 0x8c5934);
          } else {
            mat.color.setHex(0x523420);
          }
          mat.color.offsetHSL(coatHueShift, 0.03, coatLightShift);
          mat.roughness = 0.84;
          mat.metalness = 0.0;
          this.injectDeerCoatShader(mat, {
            furTex,
            aoTex,
            sunDirection,
            bindMin,
            bindSize,
            species,
            isRuff,
          });
        }
        mat.needsUpdate = true;
        return mat;
      });
      obj.material = Array.isArray(obj.material) ? upgraded : upgraded[0];
    });

    const modelWrap = new THREE.Group();
    modelWrap.scale.setScalar(proto.baseScale);
    modelWrap.rotation.y = proto.forwardYawOffset;
    modelWrap.position.y = proto.groundOffsetY;
    modelWrap.add(cloned);

    const root = new THREE.Group();
    root.name = `${species}-root`;
    root.add(modelWrap);

    const bones: DeerInstanceRig['bones'] = {
      body: null,
      neck1: null,
      neck2: null,
      neck3: null,
      head: null,
    };
    cloned.traverse((obj) => {
      if (!(obj as THREE.Bone).isBone) return;
      if (obj.name === 'Body') bones.body = obj as THREE.Bone;
      else if (obj.name === 'Neck1') bones.neck1 = obj as THREE.Bone;
      else if (obj.name === 'Neck2') bones.neck2 = obj as THREE.Bone;
      else if (obj.name === 'Neck3') bones.neck3 = obj as THREE.Bone;
      else if (obj.name === 'Head') bones.head = obj as THREE.Bone;
    });

    return {
      root,
      modelWrap,
      animations: proto.gltf.animations,
      bones,
    };
  }
}
