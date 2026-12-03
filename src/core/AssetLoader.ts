import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';

export type ProgressCallback = (loaded: number, total: number, label: string) => void;

export class AssetLoader {
  private readonly gltfLoader = new GLTFLoader();
  private readonly textureLoader = new THREE.TextureLoader();
  private readonly rgbeLoader = new RGBELoader();

  private readonly gltfCache = new Map<string, Promise<GLTF>>();
  private readonly textureCache = new Map<string, Promise<THREE.Texture>>();
  private readonly hdrCache = new Map<string, Promise<THREE.DataTexture>>();

  private totalTasks = 0;
  private completedTasks = 0;
  private onProgress?: ProgressCallback;

  public setProgressCallback(cb?: ProgressCallback): void {
    this.onProgress = cb;
  }

  private track<T>(label: string, promise: Promise<T>): Promise<T> {
    this.totalTasks++;
    this.emitProgress(label);
    return promise.finally(() => {
      this.completedTasks++;
      this.emitProgress(label);
    });
  }

  private emitProgress(label: string): void {
    this.onProgress?.(this.completedTasks, Math.max(this.totalTasks, 1), label);
  }

  public loadGLTF(url: string, label?: string): Promise<GLTF> {
    const existing = this.gltfCache.get(url);
    if (existing) return existing;

    const p = this.track(
      label ?? url,
      new Promise<GLTF>((resolve, reject) => {
        this.gltfLoader.load(url, resolve, undefined, reject);
      }),
    );
    this.gltfCache.set(url, p);
    return p;
  }

  public loadTexture(
    url: string,
    options: {
      colorSpace?: THREE.ColorSpace;
      repeat?: [number, number];
      wrapS?: THREE.Wrapping;
      wrapT?: THREE.Wrapping;
      flipY?: boolean;
      anisotropy?: number;
    } = {},
    label?: string,
  ): Promise<THREE.Texture> {
    const key = `${url}|${options.colorSpace ?? 'none'}|${options.flipY ?? true}|${options.repeat?.join(',') ?? ''}`;
    const existing = this.textureCache.get(key);
    if (existing) return existing;

    const p = this.track(
      label ?? url,
      new Promise<THREE.Texture>((resolve, reject) => {
        this.textureLoader.load(
          url,
          (tex) => {
            if (options.colorSpace) tex.colorSpace = options.colorSpace;
            tex.wrapS = options.wrapS ?? THREE.RepeatWrapping;
            tex.wrapT = options.wrapT ?? THREE.RepeatWrapping;
            if (options.repeat) tex.repeat.set(options.repeat[0], options.repeat[1]);
            if (options.flipY !== undefined) tex.flipY = options.flipY;
            tex.anisotropy = options.anisotropy ?? 8;
            tex.needsUpdate = true;
            resolve(tex);
          },
          undefined,
          reject,
        );
      }),
    );
    this.textureCache.set(key, p);
    return p;
  }

  public loadHDR(url: string, label?: string): Promise<THREE.DataTexture> {
    const existing = this.hdrCache.get(url);
    if (existing) return existing;

    const p = this.track(
      label ?? url,
      new Promise<THREE.DataTexture>((resolve, reject) => {
        this.rgbeLoader.load(
          url,
          (tex) => {
            tex.mapping = THREE.EquirectangularReflectionMapping;
            resolve(tex);
          },
          undefined,
          reject,
        );
      }),
    );
    this.hdrCache.set(url, p);
    return p;
  }
}
