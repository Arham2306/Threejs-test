import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type { PostPipeline } from '../core/Engine';
import type { PostMode } from '../core/types';

const CinematicGradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uVignetteStrength: { value: 0.24 },
    uWarmth: { value: 0.055 },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float uVignetteStrength;
    uniform float uWarmth;
    varying vec2 vUv;

    void main() {
      vec4 tex = texture2D(tDiffuse, vUv);
      vec3 col = tex.rgb;

      float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
      vec3 shadowTint = vec3(0.95, 0.99, 1.04);
      vec3 highlightTint = vec3(1.0 + uWarmth, 1.0 + uWarmth * 0.45, 1.0 - uWarmth * 0.55);
      col *= mix(shadowTint, highlightTint, smoothstep(0.15, 0.75, lum));

      col = max(col, vec3(0.0));
      col = mix(col, col * col * (3.0 - 2.0 * clamp(col, 0.0, 1.0)), 0.10);

      vec2 centered = vUv - 0.5;
      float vig = 1.0 - dot(centered, centered) * uVignetteStrength;
      col *= clamp(vig, 0.65, 1.0);

      gl_FragColor = vec4(col, tex.a);
    }
  `,
};

export interface AdaptivePostPipeline extends PostPipeline {
  setMode(mode: PostMode): void;
}

export function createPostPipeline(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): AdaptivePostPipeline {
  let width = window.innerWidth;
  let height = window.innerHeight;
  let mode: PostMode = 'bloom_half';

  const pr = renderer.getPixelRatio();
  // Use samples: 0 for faster post-processing on integrated GPUs
  const renderTarget = new THREE.WebGLRenderTarget(
    Math.max(1, Math.floor(width * pr)),
    Math.max(1, Math.floor(height * pr)),
    {
      type: THREE.HalfFloatType,
      samples: 0,
    },
  );

  const composer = new EffectComposer(renderer, renderTarget);
  composer.setPixelRatio(pr);
  composer.setSize(width, height);

  const renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);

  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(Math.max(1, Math.floor(width * 0.35)), Math.max(1, Math.floor(height * 0.35))),
    0.18,
    0.45,
    1.15,
  );
  composer.addPass(bloomPass);

  const gradePass = new ShaderPass(CinematicGradeShader);
  composer.addPass(gradePass);

  const outputPass = new OutputPass();
  composer.addPass(outputPass);

  return {
    setMode(nextMode: PostMode) {
      if (nextMode === mode) return;
      mode = nextMode;
      bloomPass.enabled = nextMode === 'bloom_half';
      gradePass.enabled = nextMode !== 'direct';
    },
    render() {
      if (mode === 'direct') {
        renderer.render(scene, camera);
        return;
      }
      composer.render();
    },
    resize(w: number, h: number) {
      width = w;
      height = h;
      const curPr = renderer.getPixelRatio();
      composer.setPixelRatio(curPr);
      composer.setSize(w, h);
      bloomPass.setSize(Math.max(1, Math.floor(w * 0.35)), Math.max(1, Math.floor(h * 0.35)));
    },
    dispose() {
      composer.dispose();
      renderTarget.dispose();
    },
  };
}
