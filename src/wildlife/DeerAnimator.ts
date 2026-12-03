import * as THREE from 'three';
import type { DeerActionState } from '../core/types';
import type { DeerInstanceRig } from './DeerAssetInspector';

const CLIP_CANDIDATES: Record<DeerActionState, string[]> = {
  idle: ['AnimalArmature|Idle', 'AnimalArmature|Idle_2'],
  idle_alert: ['AnimalArmature|Idle_2', 'AnimalArmature|Idle_Headlow', 'AnimalArmature|Idle'],
  walk: ['AnimalArmature|Walk'],
  gallop: ['AnimalArmature|Gallop'],
  graze: ['AnimalArmature|Eating', 'AnimalArmature|Idle_Headlow'],
  drink: ['AnimalArmature|Idle_Headlow', 'AnimalArmature|Eating'],
};

export class DeerAnimator {
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions = new Map<DeerActionState, THREE.AnimationAction>();
  private readonly rig: DeerInstanceRig;

  private currentState: DeerActionState = 'idle';
  private activeAction: THREE.AnimationAction;
  private drinkBlend = 0;
  private lookYaw = 0;
  private targetLookYaw = 0;

  // Calibrated natural clip ground speeds (m/s) to lock stride to velocity
  private readonly walkNaturalSpeed = 1.45;
  private readonly gallopNaturalSpeed = 5.4;

  // Discovered local rotation axis on Neck1/Neck2 that pitches the head downward
  private pitchAxis: 'x' | 'z' = 'x';
  private pitchSign = 1;
  private yawAxis: 'y' | 'z' = 'y';

  private readonly tmpH0 = new THREE.Vector3();
  private readonly tmpH1 = new THREE.Vector3();

  constructor(rig: DeerInstanceRig, initialState: DeerActionState = 'idle', phaseSeed = 0) {
    this.rig = rig;
    this.mixer = new THREE.AnimationMixer(rig.modelWrap);

    const byName = new Map<string, THREE.AnimationClip>();
    for (const clip of rig.animations) {
      byName.set(clip.name, clip);
    }

    const states: DeerActionState[] = ['idle', 'idle_alert', 'walk', 'gallop', 'graze', 'drink'];
    for (const state of states) {
      let clip: THREE.AnimationClip | undefined;
      for (const candidate of CLIP_CANDIDATES[state]) {
        clip = byName.get(candidate);
        if (clip) break;
      }
      if (!clip && rig.animations.length > 0) {
        clip = rig.animations[0];
      }
      if (clip) {
        const action = this.mixer.clipAction(clip);
        action.enabled = true;
        action.setLoop(THREE.LoopRepeat, Infinity);
        this.actions.set(state, action);
      }
    }

    const startAction = this.actions.get(initialState) ?? this.actions.get('idle')!;
    this.currentState = initialState;
    this.activeAction = startAction;
    this.activeAction.play();
    this.activeAction.time = (phaseSeed * 1.73) % Math.max(startAction.getClip().duration, 0.1);
    this.mixer.update(0.016);

    this.probeNeckAxes();
  }

  private probeNeckAxes(): void {
    const neck = this.rig.bones.neck1;
    const head = this.rig.bones.head;
    if (!neck || !head) return;

    this.rig.root.updateMatrixWorld(true);
    head.getWorldPosition(this.tmpH0);

    const origX = neck.rotation.x;
    const origZ = neck.rotation.z;

    neck.rotation.x = origX + 0.15;
    this.rig.root.updateMatrixWorld(true);
    head.getWorldPosition(this.tmpH1);
    const dyX = this.tmpH1.y - this.tmpH0.y;
    neck.rotation.x = origX;

    neck.rotation.z = origZ + 0.15;
    this.rig.root.updateMatrixWorld(true);
    head.getWorldPosition(this.tmpH1);
    const dyZ = this.tmpH1.y - this.tmpH0.y;
    neck.rotation.z = origZ;

    if (Math.abs(dyX) >= Math.abs(dyZ)) {
      this.pitchAxis = 'x';
      this.pitchSign = dyX < 0 ? 1 : -1;
      this.yawAxis = 'z';
    } else {
      this.pitchAxis = 'z';
      this.pitchSign = dyZ < 0 ? 1 : -1;
      this.yawAxis = 'y';
    }
    this.rig.root.updateMatrixWorld(true);
  }

  public setState(nextState: DeerActionState, fadeSec = 0.35): void {
    if (nextState === this.currentState) return;
    const nextAction = this.actions.get(nextState);
    if (!nextAction) return;

    this.currentState = nextState;
    if (nextAction === this.activeAction) return;

    nextAction.reset();
    nextAction.enabled = true;
    nextAction.setEffectiveWeight(1.0);
    nextAction.play();
    this.activeAction.crossFadeTo(nextAction, fadeSec, true);
    this.activeAction = nextAction;
  }

  public setTargetLookYaw(yawRad: number): void {
    this.targetLookYaw = THREE.MathUtils.clamp(yawRad, -0.55, 0.55);
  }

  public getState(): DeerActionState {
    return this.currentState;
  }

  public update(dt: number, actualSpeed: number): void {
    // Synchronize animation playback speed strictly to ground velocity
    if (this.currentState === 'walk') {
      this.activeAction.timeScale = THREE.MathUtils.clamp(actualSpeed / this.walkNaturalSpeed, 0.45, 1.75);
    } else if (this.currentState === 'gallop') {
      this.activeAction.timeScale = THREE.MathUtils.clamp(actualSpeed / this.gallopNaturalSpeed, 0.5, 1.65);
    } else if (this.currentState === 'graze') {
      this.activeAction.timeScale = 0.85;
    } else if (this.currentState === 'drink') {
      this.activeAction.timeScale = 0.55;
    } else {
      this.activeAction.timeScale = 1.0;
    }

    this.mixer.update(dt);

    // Smooth procedural neck/head bone layer for drinking reach & natural head turns
    const targetDrink = this.currentState === 'drink' ? 1.0 : 0.0;
    this.drinkBlend = THREE.MathUtils.lerp(this.drinkBlend, targetDrink, 1 - Math.exp(-dt * 4.5));
    this.lookYaw = THREE.MathUtils.lerp(this.lookYaw, this.targetLookYaw, 1 - Math.exp(-dt * 3.2));

    const { neck1, neck2, neck3, head } = this.rig.bones;
    if (this.drinkBlend > 0.005) {
      // Steady low reach toward water across Idle_Headlow cycle
      const dip = this.drinkBlend * 0.28 * this.pitchSign;
      if (neck1) neck1.rotation[this.pitchAxis] += dip;
      if (neck2) neck2.rotation[this.pitchAxis] += dip * 0.65;
      if (neck3) neck3.rotation[this.pitchAxis] += dip * 0.35;
    }
    if (Math.abs(this.lookYaw) > 0.005) {
      const lookWeight = this.currentState === 'graze' || this.currentState === 'drink' ? 0.25 : 1.0;
      if (neck2) neck2.rotation[this.yawAxis] += this.lookYaw * 0.45 * lookWeight;
      if (head) head.rotation[this.yawAxis] += this.lookYaw * 0.55 * lookWeight;
    }
  }
}
