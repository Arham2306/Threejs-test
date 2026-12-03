import type { QualityLevel, QualityPresetConfig } from './types';

export const QUALITY_PRESETS: Record<QualityLevel, QualityPresetConfig> = {
  high: {
    level: 'high',
    label: 'HIGH',
    dprCap: 1.25,
    grassDensity: 1.0,
    grassMaxDist: 82,
    treeLodScale: 1.0,
    shadowSize: 1024,
    shadowRadius: 44,
    shadowSkipFrames: 2,
    postMode: 'bloom_half',
    waterTier: 2,
    baseFov: 64,
    cinematicFovBonus: 10,
  },
  medium: {
    level: 'medium',
    label: 'MEDIUM',
    dprCap: 1.0,
    grassDensity: 0.78,
    grassMaxDist: 68,
    treeLodScale: 0.80,
    shadowSize: 1024,
    shadowRadius: 36,
    shadowSkipFrames: 2,
    postMode: 'direct',
    waterTier: 1,
    baseFov: 52,
    cinematicFovBonus: 2,
  },
  low: {
    level: 'low',
    label: 'LOW',
    dprCap: 1.0,
    grassDensity: 0.55,
    grassMaxDist: 52,
    treeLodScale: 0.62,
    shadowSize: 512,
    shadowRadius: 28,
    shadowSkipFrames: 3,
    postMode: 'direct',
    waterTier: 0,
    baseFov: 48,
    cinematicFovBonus: 0,
  },
};

export class QualityManager {
  private currentLevel: QualityLevel = 'high';
  private adaptiveEnabled = true;
  private warmupRemaining = 3.5;
  private lowFpsDuration = 0;
  private highFpsDuration = 0;
  private onApply?: (config: QualityPresetConfig) => void;

  constructor(initialLevel: QualityLevel = 'high', adaptive = true) {
    this.currentLevel = initialLevel;
    this.adaptiveEnabled = adaptive;
  }

  public setApplyCallback(cb: (config: QualityPresetConfig) => void): void {
    this.onApply = cb;
    cb(QUALITY_PRESETS[this.currentLevel]);
  }

  public getConfig(): QualityPresetConfig {
    return QUALITY_PRESETS[this.currentLevel];
  }

  public getLevel(): QualityLevel {
    return this.currentLevel;
  }

  public isAdaptive(): boolean {
    return this.adaptiveEnabled;
  }

  public setAdaptive(enabled: boolean): void {
    this.adaptiveEnabled = enabled;
    this.lowFpsDuration = 0;
    this.highFpsDuration = 0;
  }

  public setLevel(level: QualityLevel, adaptive = this.adaptiveEnabled): void {
    this.adaptiveEnabled = adaptive;
    this.lowFpsDuration = 0;
    this.highFpsDuration = 0;
    if (level !== this.currentLevel) {
      this.currentLevel = level;
      this.onApply?.(QUALITY_PRESETS[level]);
    }
  }

  public cycleManual(): QualityLevel {
    const order: QualityLevel[] = ['high', 'medium', 'low'];
    const next = order[(order.indexOf(this.currentLevel) + 1) % order.length];
    this.setLevel(next, false);
    return next;
  }

  public update(dt: number, avgFps: number): void {
    if (!this.adaptiveEnabled) return;
    if (this.warmupRemaining > 0) {
      this.warmupRemaining -= dt;
      return;
    }

    if (avgFps < 28) {
      this.lowFpsDuration += dt;
      this.highFpsDuration = 0;
      if (this.lowFpsDuration >= 2.8) {
        this.lowFpsDuration = 0;
        if (this.currentLevel === 'high') {
          this.currentLevel = 'medium';
          this.onApply?.(QUALITY_PRESETS.medium);
        } else if (this.currentLevel === 'medium') {
          this.currentLevel = 'low';
          this.onApply?.(QUALITY_PRESETS.low);
        }
      }
    } else if (avgFps > 48) {
      this.highFpsDuration += dt;
      this.lowFpsDuration = 0;
      if (this.highFpsDuration >= 6.0) {
        this.highFpsDuration = 0;
        if (this.currentLevel === 'low') {
          this.currentLevel = 'medium';
          this.onApply?.(QUALITY_PRESETS.medium);
        } else if (this.currentLevel === 'medium') {
          this.currentLevel = 'high';
          this.onApply?.(QUALITY_PRESETS.high);
        }
      }
    } else {
      this.lowFpsDuration = Math.max(0, this.lowFpsDuration - dt * 0.5);
      this.highFpsDuration = Math.max(0, this.highFpsDuration - dt * 0.5);
    }
  }
}
