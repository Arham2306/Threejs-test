import * as THREE from 'three';

export interface WaterRendererDeps {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  waterLevel: number;
  waterMesh: THREE.Object3D;
  forestGroup: THREE.Object3D;
  vegetationGroup: THREE.Object3D;
  getAtmosphereOverlays: () => THREE.Object3D[];
}

/**
 * Manages lightweight half-res planar reflection (with oblique near-plane clipping)
 * and screen-space riverbed refraction render passes for Whispering Valley's river.
 */
export class WaterRenderer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly waterLevel: number;
  private readonly waterMesh: THREE.Object3D;
  private readonly forestGroup: THREE.Object3D;
  private readonly vegetationGroup: THREE.Object3D;
  private readonly getAtmosphereOverlays: () => THREE.Object3D[];

  private qualityTier = 2; // 2=HIGH, 1=MEDIUM, 0=LOW
  private reflectionRT: THREE.WebGLRenderTarget;
  private refractionRT: THREE.WebGLRenderTarget;
  private readonly reflectMatrix = new THREE.Matrix4();
  private readonly screenResolution = new THREE.Vector2(window.innerWidth, window.innerHeight);

  // Oblique reflection camera math temporaries
  private readonly virtualCamera = new THREE.PerspectiveCamera();
  private readonly reflectorPlane = new THREE.Plane();
  private readonly normal = new THREE.Vector3(0, 1, 0);
  private readonly reflectorWorldPos = new THREE.Vector3();
  private readonly cameraWorldPos = new THREE.Vector3();
  private readonly rotationMatrix = new THREE.Matrix4();
  private readonly lookAtPos = new THREE.Vector3(0, 0, -1);
  private readonly view = new THREE.Vector3();
  private readonly target = new THREE.Vector3();
  private readonly clipPlane = new THREE.Vector4();
  private readonly q = new THREE.Vector4();
  private readonly textureMatrixBias = new THREE.Matrix4().set(
    0.5, 0.0, 0.0, 0.5,
    0.0, 0.5, 0.0, 0.5,
    0.0, 0.0, 0.5, 0.5,
    0.0, 0.0, 0.0, 1.0,
  );

  // Frame cadence & movement check for MEDIUM tier reflection reuse
  private frameCounter = 0;
  private hasRenderedReflection = false;
  private readonly lastReflCamPos = new THREE.Vector3(9999, 9999, 9999);
  private readonly lastReflCamDir = new THREE.Vector3(0, 0, 1);
  private readonly tmpCamDir = new THREE.Vector3();

  constructor(deps: WaterRendererDeps) {
    this.renderer = deps.renderer;
    this.scene = deps.scene;
    this.waterLevel = deps.waterLevel;
    this.waterMesh = deps.waterMesh;
    this.forestGroup = deps.forestGroup;
    this.vegetationGroup = deps.vegetationGroup;
    this.getAtmosphereOverlays = deps.getAtmosphereOverlays;

    const { rw, rh } = this.getRTSizeForTier(this.qualityTier);
    this.reflectionRT = this.createTarget(rw, rh);
    this.refractionRT = this.createTarget(rw, rh);
  }

  private getRTSizeForTier(tier: number): { rw: number; rh: number } {
    if (tier >= 2) {
      return { rw: 480, rh: 270 };
    }
    return { rw: 384, rh: 216 };
  }

  private createTarget(w: number, h: number): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
    });
  }

  public getReflectionTexture(): THREE.Texture {
    return this.reflectionRT.texture;
  }

  public getRefractionTexture(): THREE.Texture {
    return this.refractionRT.texture;
  }

  public getReflectMatrix(): THREE.Matrix4 {
    return this.reflectMatrix;
  }

  public getScreenResolution(): THREE.Vector2 {
    return this.screenResolution;
  }

  public setQualityTier(tier: number): void {
    if (this.qualityTier === tier) return;
    this.qualityTier = tier;
    this.hasRenderedReflection = false;
    if (tier > 0) {
      const { rw, rh } = this.getRTSizeForTier(tier);
      this.reflectionRT.setSize(rw, rh);
      this.refractionRT.setSize(rw, rh);
    }
  }

  public resize(width: number, height: number): void {
    this.screenResolution.set(Math.max(1, width), Math.max(1, height));
  }

  private updateReflectionCamera(camera: THREE.PerspectiveCamera): void {
    this.reflectorWorldPos.set(0, this.waterLevel, 0);
    this.cameraWorldPos.setFromMatrixPosition(camera.matrixWorld);

    this.rotationMatrix.extractRotation(camera.matrixWorld);
    this.view.subVectors(this.reflectorWorldPos, this.cameraWorldPos);

    this.normal.set(0, 1, 0);
    this.view.reflect(this.normal).negate();
    this.view.add(this.reflectorWorldPos);

    this.lookAtPos.set(0, 0, -1).applyMatrix4(this.rotationMatrix).add(this.cameraWorldPos);
    this.target.subVectors(this.reflectorWorldPos, this.lookAtPos);
    this.target.reflect(this.normal).negate();
    this.target.add(this.reflectorWorldPos);

    this.virtualCamera.position.copy(this.view);
    this.virtualCamera.up.set(0, 1, 0).applyMatrix4(this.rotationMatrix).reflect(this.normal);
    this.virtualCamera.lookAt(this.target);

    this.virtualCamera.far = camera.far;
    this.virtualCamera.near = camera.near;
    this.virtualCamera.fov = camera.fov;
    this.virtualCamera.aspect = camera.aspect;
    this.virtualCamera.updateMatrixWorld();
    this.virtualCamera.projectionMatrix.copy(camera.projectionMatrix);

    // Compute texture projection matrix BEFORE oblique clip plane overwrites near clip
    this.reflectMatrix.copy(this.textureMatrixBias);
    this.reflectMatrix.multiply(this.virtualCamera.projectionMatrix);
    this.reflectMatrix.multiply(this.virtualCamera.matrixWorldInverse);

    // Lengyel oblique near-plane clipping along y = waterLevel so underwater terrain never mirrors
    this.reflectorPlane.setFromNormalAndCoplanarPoint(this.normal, this.reflectorWorldPos);
    this.reflectorPlane.applyMatrix4(this.virtualCamera.matrixWorldInverse);

    this.clipPlane.set(
      this.reflectorPlane.normal.x,
      this.reflectorPlane.normal.y,
      this.reflectorPlane.normal.z,
      this.reflectorPlane.constant,
    );

    const proj = this.virtualCamera.projectionMatrix;
    const elem = proj.elements;
    this.q.x = (Math.sign(this.clipPlane.x) + elem[8]) / elem[0];
    this.q.y = (Math.sign(this.clipPlane.y) + elem[9]) / elem[5];
    this.q.z = -1.0;
    this.q.w = (1.0 + elem[10]) / elem[14];

    const c = this.clipPlane.multiplyScalar(2.0 / this.clipPlane.dot(this.q));
    elem[2] = c.x;
    elem[6] = c.y;
    elem[10] = c.z + 1.0 - 0.0005;
    elem[14] = c.w;
  }

  public renderPrePasses(camera: THREE.PerspectiveCamera): void {
    if (this.qualityTier <= 0 || camera.position.y <= this.waterLevel + 0.05) {
      return;
    }

    camera.updateMatrixWorld();
    this.updateReflectionCamera(camera);

    this.frameCounter++;
    camera.getWorldDirection(this.tmpCamDir);
    const camMoved =
      this.lastReflCamPos.distanceToSquared(camera.position) > 0.22 ||
      this.lastReflCamDir.dot(this.tmpCamDir) < 0.996;
    const renderReflection =
      !this.hasRenderedReflection || camMoved || (this.frameCounter % 2 === 0);

    const prevTarget = this.renderer.getRenderTarget();
    const prevXr = this.renderer.xr.enabled;
    const prevShadowAuto = this.renderer.shadowMap.autoUpdate;
    const prevShadowNeeds = this.renderer.shadowMap.needsUpdate;

    const prevWaterVis = this.waterMesh.visible;
    const prevForestVis = this.forestGroup.visible;
    const prevVegVis = this.vegetationGroup.visible;
    const overlays = this.getAtmosphereOverlays();
    const prevOverlayVis = overlays.map((o) => o.visible);

    this.renderer.xr.enabled = false;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = false;

    try {
      this.waterMesh.visible = false;
      for (let i = 0; i < overlays.length; i++) {
        overlays[i].visible = false;
      }

      // 1. Planar Reflection pass (sky + terrain + trees + props + deer; skip grass blades for speed)
      if (renderReflection) {
        this.vegetationGroup.visible = false;
        this.forestGroup.visible = prevForestVis;
        this.renderer.setRenderTarget(this.reflectionRT);
        this.renderer.clear();
        this.renderer.render(this.scene, this.virtualCamera);

        this.hasRenderedReflection = true;
        this.lastReflCamPos.copy(camera.position);
        this.lastReflCamDir.copy(this.tmpCamDir);
      }

      // 2. Riverbed Refraction pass (terrain + riverbed boulders + deer legs; skip forest canopy & grass)
      this.forestGroup.visible = false;
      this.vegetationGroup.visible = false;
      this.renderer.setRenderTarget(this.refractionRT);
      this.renderer.clear();
      this.renderer.render(this.scene, camera);
    } finally {
      this.waterMesh.visible = prevWaterVis;
      this.forestGroup.visible = prevForestVis;
      this.vegetationGroup.visible = prevVegVis;
      for (let i = 0; i < overlays.length; i++) {
        overlays[i].visible = prevOverlayVis[i];
      }

      this.renderer.xr.enabled = prevXr;
      this.renderer.shadowMap.autoUpdate = prevShadowAuto;
      this.renderer.shadowMap.needsUpdate = prevShadowNeeds;
      this.renderer.setRenderTarget(prevTarget);
    }
  }

  public dispose(): void {
    this.reflectionRT.dispose();
    this.refractionRT.dispose();
  }
}
