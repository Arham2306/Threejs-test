import './style.css';
import * as THREE from 'three';
import { AssetLoader } from './core/AssetLoader';
import { Engine } from './core/Engine';
import { QualityManager } from './core/QualityManager';
import type { CameraMode, QualityLevel } from './core/types';
import { CollisionWorld } from './physics/CollisionWorld';
import { installHeightFogShaderChunks } from './rendering/HeightFog';
import { RiverSystem } from './world/RiverSystem';
import { TerrainSystem } from './world/TerrainSystem';
import { buildCanopyAoTexture, createTerrainPBRMaterial } from './world/TerrainMaterial';
import { createWaterMaterial } from './world/WaterMaterial';
import { WaterRenderer } from './world/WaterRenderer';
import { ForestSystem } from './world/ForestSystem';
import { PropsSystem } from './world/PropsSystem';
import { VegetationSystem } from './world/VegetationSystem';
import { AtmosphereSystem } from './world/AtmosphereSystem';
import { createPostPipeline, type AdaptivePostPipeline } from './rendering/PostProcessing';
import { WildlifeManager } from './wildlife/WildlifeManager';
import { CameraController } from './cinematic/CameraController';
import { CinematicCameraSystem } from './cinematic/CinematicCameraSystem';
import { HUD } from './ui/HUD';

async function bootstrap(): Promise<void> {
  // Install global altitude-based valley mist & directional sun fog before any shader compiles
  installHeightFogShaderChunks(new THREE.Vector3(0.68, 0.31, -0.66).normalize());

  const appContainer = document.getElementById('app');
  if (!appContainer) throw new Error('Missing #app container');

  const engine = new Engine(appContainer);
  engine.setPhase(6);

  const qualityManager = new QualityManager('high', true);
  engine.setQualityManager(qualityManager);

  const loader = new AssetLoader();
  const collision = new CollisionWorld();

  let cameraController!: CameraController;
  let wildlife!: WildlifeManager;
  let cinematic!: CinematicCameraSystem;

  const hud = new HUD({
    onModeChange: (mode: CameraMode) => {
      cameraController?.setMode(mode);
      hud.setActiveMode(cameraController?.getMode() ?? 'free');
    },
    onTogglePlay: () => {
      if (!cinematic) return false;
      const next = !cinematic.isPaused();
      cinematic.setPaused(next);
      return next;
    },
    onSeek: (t: number) => {
      cinematic?.seek(t);
    },
    onJumpToShot: (idx: number) => {
      if (!cinematic) return;
      cameraController.setMode('cinematic');
      hud.setActiveMode('cinematic');
      cinematic.jumpToShot(idx);
    },
    onCycleFollow: () => {
      if (wildlife) {
        cameraController.cycleFollowDeer(wildlife.getSnapshots().length);
      }
    },
    onCycleQuality: () => {
      qualityManager.cycleManual();
    },
  });

  loader.setProgressCallback((loaded, total, label) => {
    hud.setProgress(loaded, total, label);
  });

  // 1. River & Terrain
  const river = new RiverSystem();
  const terrain = new TerrainSystem(river);
  river.calibrateDrinkingSpots((x, z) => terrain.getHeightAt(x, z));
  engine.scene.add(terrain.mesh);
  engine.scene.add(river.group);
  engine.registerUpdatable(river);

  cameraController = new CameraController(engine.renderer.domElement, terrain);

  // 2. Atmosphere & Golden-Hour Lighting + HDRI IBL
  const atmosphere = await AtmosphereSystem.create(engine.scene, engine.renderer, loader);
  atmosphere.upgradeToCinematicAtmosphere();
  engine.registerUpdatable(atmosphere);

  // 3. Multi-Species Forest, Rocks & Obstacles (must precede water flow/wake bake)
  const forest = new ForestSystem(terrain, collision, atmosphere.sunDirection);
  forest.setWindEnabled(true, 0.55);
  forest.setLODEnabled(true);
  engine.scene.add(forest.group);
  engine.registerUpdatable(forest);

  const props = await PropsSystem.create(loader, terrain, river, collision);
  engine.scene.add(props.group);

  // 4. Dense 3-Layer Curved Grass, Wildflowers, Leaf Litter & Terrain Canopy AO
  const canopyAoTex = buildCanopyAoTexture(forest.getPlacements(), props.getRiverObstacles());
  const vegetation = await VegetationSystem.create(
    loader,
    terrain,
    river,
    collision,
    atmosphere.sunDirection,
    canopyAoTex,
    forest.getPlacements(),
  );
  engine.scene.add(vegetation.group);
  engine.registerUpdatable(vegetation);

  // 5. Planar Reflection & Refraction Water Renderer + Terrain / Water Shaders
  const riverObstacles = props.getRiverObstacles();
  river.setRiverObstacles(riverObstacles);
  const flowWakeTex = river.buildFlowAndWakeTexture(riverObstacles);
  const waterRenderer = new WaterRenderer({
    renderer: engine.renderer,
    scene: engine.scene,
    waterLevel: river.getWaterLevel(),
    waterMesh: river.getWaterMesh(),
    forestGroup: forest.group,
    vegetationGroup: vegetation.group,
    getAtmosphereOverlays: () => atmosphere.getAtmosphereOverlays(),
  });

  const [terrainMat, waterMat] = await Promise.all([
    createTerrainPBRMaterial(loader, canopyAoTex),
    createWaterMaterial({
      loader,
      heightTexture: terrain.getHeightTexture(),
      flowWakeTexture: flowWakeTex,
      reflectionTexture: waterRenderer.getReflectionTexture(),
      refractionTexture: waterRenderer.getRefractionTexture(),
      reflectMatrix: waterRenderer.getReflectMatrix(),
      screenResolution: waterRenderer.getScreenResolution(),
      sunDirection: atmosphere.sunDirection,
      waterLevel: river.getWaterLevel(),
      ripples: river.getRippleUniforms(),
      riverRockPos: river.getGpuRockPosUniforms(),
      riverRockFlow: river.getGpuRockFlowUniforms(),
    }),
  ]);
  terrain.setMaterial(terrainMat);
  river.setWaterMaterial(waterMat);
  engine.setPreRenderPass((cam) => waterRenderer.renderPrePasses(cam));
  engine.setResizeHook((w, h) => waterRenderer.resize(w, h));

  engine.setMetricsProvider({
    getActiveGrassInstances: () => vegetation.getActiveGrassInstances(),
    getVisibleTreeCounts: () => forest.getVisibleTreeCounts(),
  });

  // 6. Autonomous Wildlife + Grass Trampling Interaction
  wildlife = await WildlifeManager.create(loader, terrain, river, collision, atmosphere.sunDirection, canopyAoTex);
  engine.scene.add(wildlife.group);
  engine.registerUpdatable(wildlife);
  engine.setDeerProvider(() => wildlife.getSnapshots());
  const deerPosBuffer = Array.from({ length: 8 }, () => ({ x: 9999, y: 0, z: 9999, fx: 0, fz: 1, speed: 0 }));
  engine.registerUpdatable({
    update: () => {
      const snaps = wildlife.getSnapshots();
      for (let i = 0; i < snaps.length && i < 8; i++) {
        deerPosBuffer[i].x = snaps[i].position.x;
        deerPosBuffer[i].y = snaps[i].position.y;
        deerPosBuffer[i].z = snaps[i].position.z;
        deerPosBuffer[i].fx = snaps[i].forward.x;
        deerPosBuffer[i].fz = snaps[i].forward.z;
        deerPosBuffer[i].speed = snaps[i].speed;
      }
      vegetation.setDeerPositions(deerPosBuffer);
    },
  });

  // 7. Attach controllers + Adaptive Post-Processing & Quality Preset Hookup
  const postPipeline: AdaptivePostPipeline = createPostPipeline(
    engine.renderer,
    engine.scene,
    cameraController.camera,
  );
  engine.setPostPipeline(postPipeline);

  let activeQualityCfg = qualityManager.getConfig();
  qualityManager.setApplyCallback((cfg) => {
    activeQualityCfg = cfg;
    engine.applyDprCap(cfg.dprCap);
    postPipeline.setMode(cfg.postMode);
    atmosphere.applyQuality(cfg.shadowSize, cfg.shadowRadius, cfg.shadowSkipFrames, engine.renderer);
    forest.setMidShadowEnabled(cfg.level === 'high');
    river.setQualityTier(cfg.waterTier);
    waterRenderer.setQualityTier(cfg.waterTier);
    cameraController.setBaseFov(cfg.baseFov);
    cinematic?.setFovBonus(cfg.cinematicFovBonus);
    hud.setQualityDisplay(cfg.level, qualityManager.isAdaptive());
  });

  engine.attachControllers(cameraController, hud, (cam) => {
    atmosphere.updateShadowFocus(cam, engine.renderer);
    forest.updateLOD(cam, activeQualityCfg.treeLodScale, atmosphere.getShadowFocusTarget());
    vegetation.updateLOD(cam, activeQualityCfg.grassDensity, activeQualityCfg.grassMaxDist);
  });

  // 8. Independent Cinematic Direction
  cinematic = new CinematicCameraSystem(terrain, river, collision, props.getHeroLog());
  cinematic.setFovBonus(activeQualityCfg.cinematicFovBonus);
  engine.setCinematicDirector(cinematic, cinematic.getShotList(), cinematic.totalDuration);
  cameraController.setMode('cinematic');
  hud.setActiveMode('cinematic');

  // Expose QA & Inspection Hook
  (window as unknown as Record<string, unknown>).__FOREST_APP__ = {
    getStats: () => engine.getStats(),
    getSpeciesCounts: () => forest.getSpeciesCounts(),
    getColliderCount: () => collision.getColliderCount(),
    getGrassCount: () => vegetation.getGrassBladeCount(),
    getActiveGrass: () => vegetation.getActiveGrassInstances(),
    getVisibleTrees: () => forest.getVisibleTreeCounts(),
    getTerrainHeight: (x: number, z: number) => terrain.getHeightAt(x, z),
    setQuality: (level: QualityLevel, adaptive = false) => {
      qualityManager.setLevel(level, adaptive);
    },
    getQuality: () => ({
      level: qualityManager.getLevel(),
      adaptive: qualityManager.isAdaptive(),
    }),
    setStatsVisible: (visible: boolean) => {
      hud.toggleStats(visible);
    },
    setCameraMode: (mode: CameraMode) => {
      cameraController.setMode(mode);
      hud.setActiveMode(cameraController.getMode());
    },
    setCameraPose: (pos: [number, number, number], target: [number, number, number]) => {
      cameraController.setPose(pos, target);
      hud.setActiveMode('free');
    },
    jumpToShot: (idx: number) => {
      cameraController.setMode('cinematic');
      hud.setActiveMode('cinematic');
      cinematic.jumpToShot(idx);
    },
    seekCinematic: (t: number) => {
      cinematic.seek(t);
    },
    getCameraFov: () => cameraController.camera.fov,
    getRiverObstacles: () => riverObstacles.slice(0, 12),
    getDeerSnapshots: () => wildlife.getSnapshots(),
    getPhaseStatus: () => ({ phase: 6, ready: true }),
  };

  hud.hideLoading();
  engine.start();
}

bootstrap().catch((err) => {
  console.error('Bootstrap failed:', err);
});
