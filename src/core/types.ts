import type * as THREE from 'three';

export interface IUpdatable {
  update(dt: number, elapsed: number): void;
}

export interface RiverDrinkSpot {
  id: string;
  /** Standing position on the riverbank where a deer plants its hooves */
  standPos: THREE.Vector3;
  /** Point in the water/shoreline the deer faces to drink */
  waterPos: THREE.Vector3;
  /** Normalized direction from standPos toward waterPos in XZ */
  faceDir: THREE.Vector3;
  /** Distance from river centerline */
  riverDist: number;
}

export interface RiverClosestPoint {
  point: THREE.Vector3;
  tangent: THREE.Vector3;
  /** Signed distance from shoreline (negative = inside river, positive = on land) */
  signedBankDist: number;
  /** Unsigned distance from river centerline */
  centerDist: number;
  halfWidth: number;
  uAlong: number;
}

export interface IRiverQuery {
  getWaterLevel(): number;
  getClosestPoint(x: number, z: number): RiverClosestPoint;
  sampleCurveAt(u: number): { point: THREE.Vector3; tangent: THREE.Vector3; halfWidth: number };
  getDrinkingSpots(): readonly RiverDrinkSpot[];
  emitRipple(x: number, z: number, strength?: number): void;
}

export interface ITerrainQuery {
  getHeightAt(x: number, z: number): number;
  getNormalAt(x: number, z: number, target?: THREE.Vector3): THREE.Vector3;
  getSlopeAt(x: number, z: number): number;
  getRiverDistanceAt(x: number, z: number): number;
  getWaterLevel(): number;
  isInWater(x: number, z: number): boolean;
  getWorldRadius(): number;
}

export type ColliderTag = 'tree' | 'rock' | 'log' | 'stump' | 'boundary';

export interface CircleCollider {
  kind: 'circle';
  id: string;
  x: number;
  z: number;
  radius: number;
  tag: ColliderTag;
}

export interface SegmentCollider {
  kind: 'segment';
  id: string;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  radius: number;
  tag: ColliderTag;
}

export type Collider = CircleCollider | SegmentCollider;

export interface ICollisionWorld {
  addCylinder(id: string, x: number, z: number, radius: number, tag: ColliderTag): void;
  addSegment(id: string, ax: number, az: number, bx: number, bz: number, radius: number, tag: ColliderTag): void;
  queryNearby(x: number, z: number, radius: number): Collider[];
  resolveCircle(pos: THREE.Vector2, radius: number): boolean;
  isBlocked(x: number, z: number, radius: number): boolean;
}

export type DeerSpecies = 'stag' | 'doe';

export type DeerActionState =
  | 'idle'
  | 'idle_alert'
  | 'walk'
  | 'gallop'
  | 'graze'
  | 'drink';

export interface IDeerSnapshot {
  readonly id: string;
  readonly species: DeerSpecies;
  readonly position: THREE.Vector3;
  readonly forward: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  readonly speed: number;
  readonly state: DeerActionState;
  readonly headWorldPos: THREE.Vector3;
}

export type CameraMode = 'cinematic' | 'free' | 'follow';

export type QualityLevel = 'high' | 'medium' | 'low';

export type PostMode = 'bloom_half' | 'grade_only' | 'direct';

export interface QualityPresetConfig {
  level: QualityLevel;
  label: string;
  dprCap: number;
  grassDensity: number;
  grassMaxDist: number;
  treeLodScale: number;
  shadowSize: number;
  shadowRadius: number;
  shadowSkipFrames: number;
  postMode: PostMode;
  waterTier: number;
  baseFov: number;
  cinematicFovBonus: number;
}

export interface EngineStats {
  fps: number;
  avgFps: number;
  frameTimeMs: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  activeGrassClumps: number;
  activeGrassBlades: number;
  visibleTrees: number;
  visibleTreesLod0: number;
  visibleTreesLod1: number;
  visibleTreesLod2: number;
  qualityLevel: QualityLevel;
  adaptiveQuality: boolean;
  phase: number;
  cameraMode: CameraMode;
  shotIndex: number;
  shotTitle: string;
  cinematicTime: number;
  cinematicDuration: number;
}
