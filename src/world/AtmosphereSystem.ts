import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { AssetLoader } from '../core/AssetLoader';
import type { IUpdatable } from '../core/types';
import { createRng } from '../utils/noise';

export class AtmosphereSystem implements IUpdatable {
  public readonly sunDirection = new THREE.Vector3(0.68, 0.31, -0.66).normalize();
  public readonly sunLight: THREE.DirectionalLight;
  public readonly hemiLight: THREE.HemisphereLight;
  public readonly skyMesh: THREE.Mesh;

  private readonly scene: THREE.Scene;
  private readonly shadowTarget = new THREE.Object3D();
  private shadowRadius = 38;
  private readonly shadowDist = 110;
  private shadowSkipFrames = 1;
  private shadowFrameCounter = 0;
  private dustPoints: THREE.Points | null = null;
  private dustMaterial: THREE.ShaderMaterial | null = null;
  private sunShaftsMesh: THREE.Mesh | null = null;
  private sunShaftsMaterial: THREE.ShaderMaterial | null = null;
  private skyMaterial: THREE.Material;
  private skyTimeUniform: { value: number } | null = null;
  private followShadowCamera = false;
  private readonly tmpCamDir = new THREE.Vector3();

  private constructor(scene: THREE.Scene) {
    this.scene = scene;

    // Warm golden-hour sunlight with crisp canopy-to-ground contrast
    this.sunLight = new THREE.DirectionalLight(0xffd594, 3.65);
    this.sunLight.position.copy(this.sunDirection).multiplyScalar(this.shadowDist);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(1536, 1536);
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 230;
    this.sunLight.shadow.camera.left = -this.shadowRadius;
    this.sunLight.shadow.camera.right = this.shadowRadius;
    this.sunLight.shadow.camera.top = this.shadowRadius;
    this.sunLight.shadow.camera.bottom = -this.shadowRadius;
    this.sunLight.shadow.bias = -0.00045;
    this.sunLight.shadow.normalBias = 0.04;

    scene.add(this.shadowTarget);
    this.sunLight.target = this.shadowTarget;
    scene.add(this.sunLight);

    // Deeper cool sky canopy fill + forest floor bounce for richer shadow contrast
    this.hemiLight = new THREE.HemisphereLight(0x7ea8d4, 0x26311d, 0.56);
    scene.add(this.hemiLight);

    // Initial atmospheric gradient sky dome (upgraded to Rayleigh+Mie shader in Phase 2)
    const skyGeo = new THREE.SphereGeometry(280, 32, 24);
    this.skyMaterial = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uSunDir: { value: this.sunDirection.clone() },
        uTopColor: { value: new THREE.Color(0x4b77a8) },
        uHorizonColor: { value: new THREE.Color(0xebd2ad) },
        uSunColor: { value: new THREE.Color(0xffe7b8) },
      },
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uSunDir;
        uniform vec3 uTopColor;
        uniform vec3 uHorizonColor;
        uniform vec3 uSunColor;
        varying vec3 vWorldDir;
        void main() {
          vec3 dir = normalize(vWorldDir);
          float h = clamp(dir.y, 0.0, 1.0);
          vec3 col = mix(uHorizonColor, uTopColor, pow(h, 0.55));
          float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
          col += uSunColor * pow(sunDot, 10.0) * 0.35;
          col += vec3(1.0, 0.94, 0.78) * smoothstep(0.9985, 0.9997, sunDot) * 2.2;
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    this.skyMesh = new THREE.Mesh(skyGeo, this.skyMaterial);
    this.skyMesh.name = 'SkyDome';
    scene.add(this.skyMesh);

    // Distance atmospheric golden-hour mist
    scene.fog = new THREE.FogExp2(0xd8ccb8, 0.0068);
  }

  public static async create(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    loader: AssetLoader,
  ): Promise<AtmosphereSystem> {
    const sys = new AtmosphereSystem(scene);
    const hdr = await loader.loadHDR('/assets/hdri/birchwood_1k.hdr', 'Forest HDRI');
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    const envRT = pmrem.fromEquirectangular(hdr);
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.55;
    hdr.dispose();
    pmrem.dispose();
    return sys;
  }

  public upgradeToCinematicAtmosphere(): void {
    // Phase 2 + Phase B: Rayleigh/Mie sky + layered sunlit cumulus/cirrus clouds + mist & shafts
    this.skyMaterial.dispose();
    const skyTime = { value: 0 };
    this.skyTimeUniform = skyTime;
    this.skyMaterial = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: true,
      uniforms: {
        uTime: skyTime,
        uSunDir: { value: this.sunDirection.clone() },
        uZenithColor: { value: new THREE.Color(0x28568a) },
        uHorizonColor: { value: new THREE.Color(0xf2ca92) },
        uBackHorizonColor: { value: new THREE.Color(0x9cb3c9) },
        uSunGlowColor: { value: new THREE.Color(0xffd28a) },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uZenithColor;
        uniform vec3 uHorizonColor;
        uniform vec3 uBackHorizonColor;
        uniform vec3 uSunGlowColor;
        varying vec3 vDir;

        float skyHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }

        float skyNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(skyHash(i), skyHash(i + vec2(1.0, 0.0)), f.x),
            mix(skyHash(i + vec2(0.0, 1.0)), skyHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }

        float cloudFbm(vec2 p) {
          float sum = 0.0;
          float amp = 0.56;
          mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
          for (int i = 0; i < 3; i++) {
            sum += amp * skyNoise(p);
            p = rot * p * 2.04 + vec2(3.1, 1.7);
            amp *= 0.52;
          }
          return sum;
        }

        float hgPhase(float mu, float g) {
          float g2 = g * g;
          return (1.0 - g2) / (4.0 * 3.14159 * pow(max(1.0 + g2 - 2.0 * g * mu, 0.001), 1.5));
        }

        void main() {
          vec3 dir = normalize(vDir);
          vec3 sunDir = normalize(uSunDir);
          float y = clamp(dir.y, 0.0, 1.0);
          float sunAlign = dot(dir, sunDir) * 0.5 + 0.5;
          vec3 horizon = mix(uBackHorizonColor, uHorizonColor, pow(sunAlign, 1.45));
          vec3 sky = mix(horizon, uZenithColor, pow(y, 0.54));

          // Mie forward scattering halo
          float mu = max(dot(dir, sunDir), 0.0);
          float mie = pow(mu, 6.0) * 0.34 + pow(mu, 42.0) * 0.62;
          sky += uSunGlowColor * mie;

          // Procedural volumetric-style cumulus & high cirrus decks above horizon
          if (dir.y > 0.015) {
            float horizonFade = smoothstep(0.02, 0.24, dir.y);
            float tCloud = 1.0 / (dir.y + 0.14);
            vec2 cloudUv = dir.xz * tCloud * 0.44 + vec2(uTime * 0.0085, uTime * 0.0038);

            // High altitude wispy cirrus streaks
            vec2 cirrusUv = dir.xz * tCloud * 0.85 * mat2(0.85, 0.52, -0.52, 0.85) + vec2(uTime * 0.005, -uTime * 0.002);
            float cirrusN = skyNoise(cirrusUv * vec2(1.0, 2.8)) * 0.65 + skyNoise(cirrusUv * vec2(2.3, 5.2)) * 0.35;
            float cirrus = smoothstep(0.58, 0.90, cirrusN) * 0.38 * horizonFade;
            vec3 cirrusCol = mix(vec3(0.85, 0.88, 0.94), vec3(1.18, 0.88, 0.58), pow(mu, 1.8) * 0.75 + 0.25);
            sky = mix(sky, cirrusCol, cirrus * 0.55);

            // Cumulus billows with single-step Beer-Lambert self-shadowing & silver lining
            vec2 warp = vec2(skyNoise(cloudUv * 0.8 + 4.2), skyNoise(cloudUv * 0.8 - 2.9)) * 0.45;
            float dBase = cloudFbm(cloudUv + warp);
            float cov = smoothstep(0.43, 0.72, dBase) * horizonFade;
            if (cov > 0.035) {
              float dSun = cloudFbm(cloudUv + warp + sunDir.xz * 0.11);
              float shadow = exp(-max(dSun - dBase, -0.05) * 4.8);
              float powder = 1.0 - exp(-cov * 2.6);
              float hg = mix(hgPhase(mu, 0.68), hgPhase(mu, -0.25), 0.35) * 4.4;

              vec3 shadowCol = mix(vec3(0.28, 0.36, 0.50), horizon * 0.62, 0.42);
              vec3 litCol = vec3(1.22, 1.00, 0.78) * (0.68 + 0.56 * powder);
              vec3 silverLining = vec3(1.62, 1.28, 0.84) * hg * (1.0 - cov * 0.55);
              vec3 cloudCol = mix(shadowCol, litCol, clamp(shadow, 0.15, 1.0)) + silverLining * clamp(shadow, 0.2, 1.0);
              sky = mix(sky, cloudCol, clamp(cov * 0.94, 0.0, 0.96));
            }
          }

          // Crisp solar disc behind thin clouds
          float disc = smoothstep(0.9986, 0.9996, mu);
          sky += vec3(1.0, 0.95, 0.84) * disc * 3.2;

          // Below-horizon soft ground bounce
          if (dir.y < 0.0) {
            sky = mix(horizon, vec3(0.24, 0.23, 0.19), clamp(-dir.y * 3.0, 0.0, 1.0));
          }
          gl_FragColor = vec4(sky, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    this.skyMesh.material = this.skyMaterial;

    this.scene.fog = new THREE.FogExp2(0xd4c8b4, 0.0072);
    this.createSunlitDustMotes();
    this.createSunShafts();
    this.followShadowCamera = true;
  }

  private createSunShafts(): void {
    if (this.sunShaftsMesh) return;
    const rng = createRng(88421);
    const up = new THREE.Vector3(0, 1, 0);
    const rayAxis = this.sunDirection.clone().normalize();
    const alignQuat = new THREE.Quaternion().setFromUnitVectors(up, rayAxis);
    const yawQuat = new THREE.Quaternion();
    const mat4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3(1, 1, 1);

    const geos: THREE.BufferGeometry[] = [];
    const shaftLocations: Array<[number, number, number]> = [
      [-26, 2.5, 14], [-18, 1.5, 22], [-10, 1.0, 10], [-2, 1.2, 18],
      [6, 1.4, 2], [14, 1.6, -4], [22, 2.2, 6], [28, 2.8, -10],
      [-22, 3.0, -6], [-12, 2.5, -12], [0, 2.8, -8], [10, 2.4, 16],
      [20, 3.0, 20], [-30, 3.2, 4],
    ];

    for (let i = 0; i < shaftLocations.length; i++) {
      const [bx, by, bz] = shaftLocations[i];
      const w = 4.0 + rng() * 3.0;
      const h = 11.0 + rng() * 4.5;
      const plane = new THREE.PlaneGeometry(w, h, 1, 1);
      // Offset upward along rayAxis so shafts stay nestled inside the canopy height
      yawQuat.setFromAxisAngle(rayAxis, rng() * Math.PI);
      quat.multiplyQuaternions(yawQuat, alignQuat);
      pos.set(bx, Math.min(by, 1.8), bz).addScaledVector(rayAxis, h * 0.42);
      mat4.compose(pos, quat, scale);
      plane.applyMatrix4(mat4);
      geos.push(plane);
    }

    const merged = mergeGeometries(geos, false);
    geos.forEach((g) => g.dispose());
    if (!merged) return;

    this.sunShaftsMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uSunDir: { value: this.sunDirection.clone().normalize() },
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          vUv = uv;
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uSunDir;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;

        void main() {
          vec3 V = normalize(cameraPosition - vWorldPos);
          float viewDist = length(cameraPosition - vWorldPos);
          // Fade softly at grazing camera angles so quads never read as flat edges
          float edgeAngle = smoothstep(0.35, 0.88, abs(dot(normalize(vWorldNorm), V)));
          float horizMask = pow(sin(clamp(vUv.x, 0.0, 1.0) * 3.14159265), 2.5);
          float vertMask = smoothstep(0.0, 0.35, vUv.y) * (1.0 - smoothstep(0.55, 0.96, vUv.y));
          float shimmer = 0.78 + 0.22 * sin(uTime * 0.55 + vWorldPos.x * 0.17 + vWorldPos.z * 0.13);
          float sunAlign = 0.22 + 0.78 * pow(max(dot(-V, uSunDir), 0.0), 1.6);
          float distFade = smoothstep(10.0, 24.0, viewDist) * (1.0 - smoothstep(64.0, 105.0, viewDist));

          float alpha = horizMask * vertMask * edgeAngle * shimmer * sunAlign * distFade * 0.042;
          gl_FragColor = vec4(vec3(1.0, 0.84, 0.52), alpha);
        }
      `,
    });

    this.sunShaftsMesh = new THREE.Mesh(merged, this.sunShaftsMaterial);
    this.sunShaftsMesh.name = 'VolumetricSunShafts';
    this.sunShaftsMesh.frustumCulled = false;
    this.scene.add(this.sunShaftsMesh);
  }

  private createSunlitDustMotes(): void {
    if (this.dustPoints) return;
    const count = 750;
    const positions = new Float32Array(count * 3);
    const phases = new Float32Array(count);
    const sizes = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 110;
      positions[i * 3 + 1] = 0.6 + Math.random() * 10.5;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 110;
      phases[i] = Math.random() * Math.PI * 2;
      sizes[i] = 0.7 + Math.random() * 1.4;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

    this.dustMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
      },
      vertexShader: `
        attribute float aPhase;
        attribute float aSize;
        uniform float uTime;
        uniform float uPixelRatio;
        varying float vAlpha;
        void main() {
          vec3 p = position;
          p.x += sin(uTime * 0.22 + aPhase) * 1.3;
          p.y += sin(uTime * 0.35 + aPhase * 1.7) * 0.45;
          p.z += cos(uTime * 0.19 + aPhase * 0.8) * 1.3;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          float dist = -mv.z;
          vAlpha = smoothstep(58.0, 14.0, dist) * (0.28 + 0.22 * sin(uTime * 1.2 + aPhase * 3.0));
          gl_PointSize = clamp((aSize * 26.0 * uPixelRatio) / max(dist, 1.0), 1.5, 7.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        varying float vAlpha;
        void main() {
          vec2 d = gl_PointCoord - 0.5;
          float r2 = dot(d, d);
          if (r2 > 0.25) discard;
          float soft = pow(1.0 - r2 * 4.0, 2.0);
          gl_FragColor = vec4(1.0, 0.90, 0.68, soft * vAlpha);
        }
      `,
    });

    this.dustPoints = new THREE.Points(geo, this.dustMaterial);
    this.dustPoints.name = 'SunlitPollenMotes';
    this.dustPoints.frustumCulled = false;
    this.scene.add(this.dustPoints);
  }

  public applyQuality(shadowSize: number, shadowRadius: number, shadowSkipFrames: number, renderer: THREE.WebGLRenderer): void {
    this.shadowSkipFrames = Math.max(1, shadowSkipFrames);
    this.shadowRadius = shadowRadius;
    const cam = this.sunLight.shadow.camera;
    cam.left = -shadowRadius;
    cam.right = shadowRadius;
    cam.top = shadowRadius;
    cam.bottom = -shadowRadius;
    cam.updateProjectionMatrix();

    if (this.sunLight.shadow.mapSize.x !== shadowSize) {
      this.sunLight.shadow.mapSize.set(shadowSize, shadowSize);
      if (this.sunLight.shadow.map) {
        this.sunLight.shadow.map.dispose();
        this.sunLight.shadow.map = null;
      }
    }

    renderer.shadowMap.autoUpdate = this.shadowSkipFrames <= 1;
    renderer.shadowMap.needsUpdate = true;
  }

  public getShadowFocusTarget(): THREE.Vector3 {
    return this.shadowTarget.position;
  }

  public getDustPoints(): THREE.Points | null {
    return this.dustPoints;
  }

  public getAtmosphereOverlays(): THREE.Object3D[] {
    const list: THREE.Object3D[] = [];
    if (this.dustPoints) list.push(this.dustPoints);
    if (this.sunShaftsMesh) list.push(this.sunShaftsMesh);
    return list;
  }

  public updateShadowFocus(camera: THREE.PerspectiveCamera, renderer?: THREE.WebGLRenderer): void {
    if (!this.followShadowCamera) return;
    // Focus shadow frustum ahead of camera, texel-snapped to prevent shadow swimming
    camera.getWorldDirection(this.tmpCamDir);
    const fx = camera.position.x + this.tmpCamDir.x * 28;
    const fz = camera.position.z + this.tmpCamDir.z * 28;

    const mapW = Math.max(512, this.sunLight.shadow.mapSize.x);
    const texelSize = (this.shadowRadius * 2) / mapW;
    const snappedX = Math.round(fx / texelSize) * texelSize;
    const snappedZ = Math.round(fz / texelSize) * texelSize;

    this.shadowTarget.position.set(snappedX, 0, snappedZ);
    this.sunLight.position
      .copy(this.sunDirection)
      .multiplyScalar(this.shadowDist)
      .add(this.shadowTarget.position);
    this.shadowTarget.updateMatrixWorld();

    if (renderer && this.shadowSkipFrames > 1) {
      this.shadowFrameCounter++;
      if (this.shadowFrameCounter >= this.shadowSkipFrames) {
        this.shadowFrameCounter = 0;
        renderer.shadowMap.needsUpdate = true;
      }
    }
  }

  public update(_dt: number, elapsed: number): void {
    if (this.dustMaterial) {
      this.dustMaterial.uniforms.uTime.value = elapsed;
    }
    if (this.sunShaftsMaterial) {
      this.sunShaftsMaterial.uniforms.uTime.value = elapsed;
    }
    if (this.skyTimeUniform) {
      this.skyTimeUniform.value = elapsed;
    }
  }
}
