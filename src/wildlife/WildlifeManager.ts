import * as THREE from 'three';
import type { AssetLoader } from '../core/AssetLoader';
import type { DeerActionState, DeerSpecies, ICollisionWorld, IDeerSnapshot, IRiverQuery, ITerrainQuery, IUpdatable } from '../core/types';
import { DeerAssetInspector } from './DeerAssetInspector';
import { DeerBehaviorSystem, type DeerBrainState } from './DeerBehaviorSystem';
import { DeerEntity } from './DeerEntity';

export class WildlifeManager implements IUpdatable {
  public readonly group = new THREE.Group();
  private readonly deerList: DeerEntity[] = [];
  private readonly snapshots: IDeerSnapshot[] = [];
  private readonly behavior: DeerBehaviorSystem;

  private constructor(terrain: ITerrainQuery, river: IRiverQuery, collision: ICollisionWorld) {
    this.group.name = 'WildlifeManager';
    this.behavior = new DeerBehaviorSystem(terrain, river, collision);
  }

  public static async create(
    loader: AssetLoader,
    terrain: ITerrainQuery,
    river: IRiverQuery,
    collision: ICollisionWorld,
    sunDirection?: THREE.Vector3,
    canopyAoTexture?: THREE.DataTexture,
  ): Promise<WildlifeManager> {
    const mgr = new WildlifeManager(terrain, river, collision);
    const inspector = new DeerAssetInspector();
    await inspector.preload(loader);

    const drinkSpots = river.getDrinkingSpots();
    const heroDrink = drinkSpots[3] ?? drinkSpots[0];

    const spawns: Array<{
      id: string;
      species: DeerSpecies;
      x: number;
      z: number;
      yaw: number;
      animState: DeerActionState;
      brainState: DeerBrainState;
      timer: number;
      coat: number;
      drinkSpot?: typeof heroDrink;
    }> = [
      // 1. Dominant Stag walking across sunlit south meadow
      {
        id: 'stag-1',
        species: 'stag',
        x: 10,
        z: 24,
        yaw: -0.6,
        animState: 'walk',
        brainState: 'WANDERING',
        timer: 11,
        coat: 0.25,
      },
      // 2. Stag drinking at riverbank shoreline (transitions naturally back to wandering after ~10s)
      {
        id: 'stag-2',
        species: 'stag',
        x: heroDrink.standPos.x,
        z: heroDrink.standPos.z,
        yaw: Math.atan2(heroDrink.faceDir.x, heroDrink.faceDir.z),
        animState: 'drink',
        brainState: 'DRINKING',
        timer: 10,
        coat: 0.72,
        drinkSpot: heroDrink,
      },
      // 3. Doe grazing in sunlit south meadow
      {
        id: 'doe-1',
        species: 'doe',
        x: -2,
        z: 30,
        yaw: 1.1,
        animState: 'graze',
        brainState: 'GRAZING',
        timer: 8.5,
        coat: 0.4,
      },
      // 4. Doe grazing nearby
      {
        id: 'doe-2',
        species: 'doe',
        x: -6.5,
        z: 33.5,
        yaw: -0.8,
        animState: 'graze',
        brainState: 'GRAZING',
        timer: 11.5,
        coat: 0.65,
      },
      // 5. Doe wandering on north birch terrace
      {
        id: 'doe-3',
        species: 'doe',
        x: 16,
        z: -24,
        yaw: 2.0,
        animState: 'walk',
        brainState: 'WANDERING',
        timer: 12,
        coat: 0.52,
      },
      // 6. Doe wandering briskly toward meadow
      {
        id: 'doe-4',
        species: 'doe',
        x: 24,
        z: 18,
        yaw: -1.7,
        animState: 'walk',
        brainState: 'WANDERING',
        timer: 9,
        coat: 0.18,
      },
      // 7. Doe alert near birch grove before wandering
      {
        id: 'doe-5',
        species: 'doe',
        x: 4,
        z: 36,
        yaw: -2.2,
        animState: 'idle_alert',
        brainState: 'ALERT',
        timer: 4.5,
        coat: 0.85,
      },
    ];

    spawns.forEach((s, idx) => {
      const rig = inspector.instantiate(s.species, s.coat, sunDirection, canopyAoTexture);
      const entity = new DeerEntity(s.id, s.species, rig, terrain, s.x, s.z, s.yaw, s.animState, idx + 1);
      mgr.group.add(rig.root);
      mgr.deerList.push(entity);
      mgr.snapshots.push(entity.getSnapshot());
      mgr.behavior.registerDeer(entity, s.brainState, s.timer, s.drinkSpot ?? null);
    });

    return mgr;
  }

  public getSnapshots(): readonly IDeerSnapshot[] {
    return this.snapshots;
  }

  public update(dt: number, elapsed: number): void {
    this.behavior.update(dt, elapsed);
    for (let i = 0; i < this.deerList.length; i++) {
      this.deerList[i].update(dt);
    }
  }
}
