import * as THREE from 'three';
import type { CameraController, ICinematicDirector } from '../cinematic/CameraController';
import type { HUD } from '../ui/HUD';
import type { QualityManager } from './QualityManager';
import type { CameraMode, EngineStats, IDeerSnapshot, IUpdatable } from './types';

export interface PostPipeline {
  render(): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

export interface SceneMetricsProvider {
  getActiveGrassInstances(): { clumps: number; blades: number };
  getVisibleTreeCounts(): { total: number; lod0: number; lod1: number; lod2: number };
}

export class Engine {
  public readonly scene: THREE.Scene;
  public readonly renderer: THREE.WebGLRenderer;

  private readonly updatables: IUpdatable[] = [];
  private cameraController!: CameraController;
  private cinematicDirector: ICinematicDirector | null = null;
  private qualityManager: QualityManager | null = null;
  private metricsProvider: SceneMetricsProvider | null = null;
  private hud!: HUD;
  private postPipeline: PostPipeline | null = null;
  private deerProvider: () => readonly IDeerSnapshot[] = () => [];
  private onBeforeRenderHook?: (camera: THREE.PerspectiveCamera) => void;
  private preRenderPassHook?: (camera: THREE.PerspectiveCamera) => void;
  private onResizeHook?: (width: number, height: number) => void;

  private phaseNumber = 6;
  private rafId = 0;
  private lastTime = performance.now();
  private elapsed = 0;
  private fpsAccum = 0;
  private fpsFrames = 0;
  private currentFps = 60;
  private currentFrameMs = 16.6;

  // Rolling 60-frame buffer for stable average FPS
  private readonly frameHistory = new Float32Array(60);
  private frameHistIdx = 0;
  private frameHistCount = 0;
  private avgFps = 60;

  constructor(container: HTMLElement) {
    this.scene = new THREE.Scene();

    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.info.autoReset = false;
    container.appendChild(this.renderer.domElement);

    window.addEventListener('resize', () => this.handleResize());
  }

  public attachControllers(
    cameraController: CameraController,
    hud: HUD,
    onBeforeRender?: (camera: THREE.PerspectiveCamera) => void,
  ): void {
    this.cameraController = cameraController;
    this.hud = hud;
    this.onBeforeRenderHook = onBeforeRender;
  }

  public setPhase(phase: number): void {
    this.phaseNumber = phase;
  }

  public setQualityManager(qm: QualityManager): void {
    this.qualityManager = qm;
  }

  public setMetricsProvider(provider: SceneMetricsProvider): void {
    this.metricsProvider = provider;
  }

  public setPostPipeline(pipeline: PostPipeline): void {
    this.postPipeline?.dispose();
    this.postPipeline = pipeline;
  }

  public setPreRenderPass(fn: (camera: THREE.PerspectiveCamera) => void): void {
    this.preRenderPassHook = fn;
  }

  public setResizeHook(fn: (width: number, height: number) => void): void {
    this.onResizeHook = fn;
  }

  public setDeerProvider(provider: () => readonly IDeerSnapshot[]): void {
    this.deerProvider = provider;
  }

  public registerUpdatable(item: IUpdatable): void {
    this.updatables.push(item);
  }

  public setCinematicDirector(director: ICinematicDirector, shots: Array<{ title: string }>, duration: number): void {
    this.cinematicDirector = director;
    this.cameraController.setCinematicDirector(director);
    this.hud.configureTimeline(shots, duration);
  }

  public applyDprCap(dprCap: number): void {
    const targetPr = Math.min(window.devicePixelRatio, dprCap);
    if (Math.abs(this.renderer.getPixelRatio() - targetPr) > 0.01) {
      this.renderer.setPixelRatio(targetPr);
      this.handleResize();
    }
  }

  private handleResize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.cameraController?.resize(w, h);
    this.postPipeline?.resize(w, h);
    this.onResizeHook?.(w, h);
  }

  public getStats(): EngineStats {
    const info = this.renderer.info;
    const mode: CameraMode = this.cameraController ? this.cameraController.getMode() : 'free';
    const shot = this.cinematicDirector?.getShotInfo();
    const grass = this.metricsProvider?.getActiveGrassInstances();
    const trees = this.metricsProvider?.getVisibleTreeCounts();

    return {
      fps: this.currentFps,
      avgFps: this.avgFps,
      frameTimeMs: this.currentFrameMs,
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      activeGrassClumps: grass?.clumps ?? 0,
      activeGrassBlades: grass?.blades ?? 0,
      visibleTrees: trees?.total ?? 0,
      visibleTreesLod0: trees?.lod0 ?? 0,
      visibleTreesLod1: trees?.lod1 ?? 0,
      visibleTreesLod2: trees?.lod2 ?? 0,
      qualityLevel: this.qualityManager?.getLevel() ?? 'high',
      adaptiveQuality: this.qualityManager?.isAdaptive() ?? false,
      phase: this.phaseNumber,
      cameraMode: mode,
      shotIndex: shot?.index ?? 0,
      shotTitle: shot?.title ?? 'Forest Valley',
      cinematicTime: shot?.time ?? 0,
      cinematicDuration: shot?.duration ?? 0,
    };
  }

  public start(): void {
    this.lastTime = performance.now();
    const tick = (now: number) => {
      this.rafId = requestAnimationFrame(tick);
      const rawDt = (now - this.lastTime) / 1000;
      this.lastTime = now;
      const dt = Math.min(Math.max(rawDt, 0.0001), 0.05);
      this.elapsed += dt;

      if (rawDt > 0.0005 && rawDt < 1.0) {
        this.frameHistory[this.frameHistIdx] = rawDt;
        this.frameHistIdx = (this.frameHistIdx + 1) % 60;
        if (this.frameHistCount < 60) this.frameHistCount++;
        let sum = 0;
        for (let i = 0; i < this.frameHistCount; i++) sum += this.frameHistory[i];
        this.avgFps = this.frameHistCount / Math.max(sum, 0.001);
      }

      this.fpsAccum += rawDt;
      this.fpsFrames++;
      if (this.fpsAccum >= 0.4) {
        this.currentFps = this.fpsFrames / this.fpsAccum;
        this.currentFrameMs = (this.fpsAccum / this.fpsFrames) * 1000;
        this.fpsAccum = 0;
        this.fpsFrames = 0;
      }

      this.qualityManager?.update(rawDt, this.avgFps);

      for (let i = 0; i < this.updatables.length; i++) {
        this.updatables[i].update(dt, this.elapsed);
      }

      const deer = this.deerProvider();
      this.cameraController.update(dt, deer);
      this.onBeforeRenderHook?.(this.cameraController.camera);

      this.renderer.info.reset();
      this.preRenderPassHook?.(this.cameraController.camera);
      if (this.postPipeline) {
        this.postPipeline.render();
      } else {
        this.renderer.render(this.scene, this.cameraController.camera);
      }

      const stats = this.getStats();
      if (this.cinematicDirector && stats.cameraMode === 'cinematic') {
        const s = this.cinematicDirector.getShotInfo();
        this.hud.setCaption(
          `SHOT ${s.index + 1} / 8 · CINEMATIC`,
          s.title,
          s.subtitle,
        );
        this.hud.setFade(s.fade);
      } else {
        this.hud.setFade(0);
      }
      this.hud.update(stats, now);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public stop(): void {
    cancelAnimationFrame(this.rafId);
  }
}
