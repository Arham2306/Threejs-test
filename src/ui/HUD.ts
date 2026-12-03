import type { CameraMode, EngineStats, QualityLevel } from '../core/types';

export interface HUDCallbacks {
  onModeChange: (mode: CameraMode) => void;
  onTogglePlay: () => boolean;
  onSeek: (time: number) => void;
  onJumpToShot: (index: number) => void;
  onCycleFollow: () => void;
  onCycleQuality: () => void;
}

export class HUD {
  private readonly loadingScreen: HTMLElement;
  private readonly loadingBar: HTMLElement;
  private readonly loadingStatus: HTMLElement;
  private readonly hudRoot: HTMLElement;
  private readonly fadeEl: HTMLElement;
  private readonly kickerEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly subEl: HTMLElement;
  private readonly statsEl: HTMLElement;
  private readonly timelineBar: HTMLElement;
  private readonly scrubber: HTMLInputElement;
  private readonly timeEl: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly qualityBtn: HTMLButtonElement;
  private readonly shotPillsEl: HTMLElement;
  private readonly modeButtons = new Map<CameraMode, HTMLButtonElement>();

  private shotPills: HTMLButtonElement[] = [];
  private isStatsVisible = false;
  private isHudHidden = false;
  private isScrubbing = false;
  private readonly callbacks: HUDCallbacks;

  private lastKicker = '';
  private lastTitle = '';
  private lastSub = '';
  private lastShotIdx = -1;
  private lastTimeText = '';
  private lastFade = -1;
  private lastStatsUpdateMs = 0;
  private lastQualityLabel = '';

  constructor(callbacks: HUDCallbacks) {
    this.callbacks = callbacks;

    const app = document.getElementById('app') ?? document.body;

    this.loadingScreen = document.createElement('div');
    this.loadingScreen.id = 'loading-screen';
    this.loadingScreen.innerHTML = `
      <div class="loading-title">Whispering Valley</div>
      <div class="loading-bar-wrap"><div class="loading-bar" id="loading-bar"></div></div>
      <div class="loading-status" id="loading-status">Initializing ecosystem...</div>
    `;
    app.appendChild(this.loadingScreen);
    this.loadingBar = document.getElementById('loading-bar')!;
    this.loadingStatus = document.getElementById('loading-status')!;

    const topBar = document.createElement('div');
    topBar.className = 'letterbox-bar top';
    const bottomBar = document.createElement('div');
    bottomBar.className = 'letterbox-bar bottom';
    this.fadeEl = document.createElement('div');
    this.fadeEl.id = 'cinematic-fade';
    app.append(topBar, bottomBar, this.fadeEl);

    this.hudRoot = document.createElement('div');
    this.hudRoot.id = 'hud-root';
    this.hudRoot.innerHTML = `
      <div class="hud-top">
        <div class="shot-caption">
          <div class="shot-kicker" id="shot-kicker">WHISPERING VALLEY</div>
          <div class="shot-title" id="shot-title">Forest Valley</div>
          <div class="shot-sub" id="shot-sub">Loading...</div>
        </div>
        <div class="hud-actions">
          <button class="hud-btn" data-mode="cinematic">Cinematic (C)</button>
          <button class="hud-btn active" data-mode="free">Free Orbit (F)</button>
          <button class="hud-btn" data-mode="follow">Follow Deer (D)</button>
          <button class="hud-btn" id="btn-quality">Quality: HIGH (Q)</button>
          <button class="hud-btn" id="btn-stats">Stats (P)</button>
          <button class="hud-btn" id="btn-hide">Hide HUD (H)</button>
        </div>
      </div>
      <div class="stats-panel" id="stats-panel"></div>
      <div class="hud-bottom">
        <div class="timeline-bar" id="timeline-bar" style="display:none;">
          <div class="timeline-row">
            <button class="hud-btn" id="btn-play">Pause</button>
            <input class="timeline-scrubber" id="timeline-scrubber" type="range" min="0" max="78" step="0.1" value="0" />
            <div class="timeline-time" id="timeline-time">00:00 / 01:18</div>
          </div>
          <div class="shot-pills" id="shot-pills"></div>
        </div>
      </div>
    `;
    app.appendChild(this.hudRoot);

    this.kickerEl = document.getElementById('shot-kicker')!;
    this.titleEl = document.getElementById('shot-title')!;
    this.subEl = document.getElementById('shot-sub')!;
    this.statsEl = document.getElementById('stats-panel')!;
    this.timelineBar = document.getElementById('timeline-bar')!;
    this.scrubber = document.getElementById('timeline-scrubber') as HTMLInputElement;
    this.timeEl = document.getElementById('timeline-time')!;
    this.playBtn = document.getElementById('btn-play') as HTMLButtonElement;
    this.qualityBtn = document.getElementById('btn-quality') as HTMLButtonElement;
    this.shotPillsEl = document.getElementById('shot-pills')!;

    this.hudRoot.querySelectorAll<HTMLButtonElement>('button[data-mode]').forEach((btn) => {
      const mode = btn.dataset.mode as CameraMode;
      this.modeButtons.set(mode, btn);
      btn.addEventListener('click', () => {
        if (mode === 'follow' && btn.classList.contains('active')) {
          this.callbacks.onCycleFollow();
        } else {
          this.callbacks.onModeChange(mode);
        }
      });
    });

    this.qualityBtn.addEventListener('click', () => this.callbacks.onCycleQuality());
    document.getElementById('btn-stats')!.addEventListener('click', () => this.toggleStats());
    document.getElementById('btn-hide')!.addEventListener('click', () => this.toggleHud());
    this.playBtn.addEventListener('click', () => {
      const paused = this.callbacks.onTogglePlay();
      this.playBtn.textContent = paused ? 'Play' : 'Pause';
    });

    this.scrubber.addEventListener('pointerdown', () => {
      this.isScrubbing = true;
    });
    this.scrubber.addEventListener('pointerup', () => {
      this.isScrubbing = false;
    });
    this.scrubber.addEventListener('input', () => {
      this.callbacks.onSeek(parseFloat(this.scrubber.value));
    });

    window.addEventListener('keydown', (e) => this.handleKeyDown(e));
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.target instanceof HTMLInputElement) return;
    const key = e.key.toLowerCase();
    if (key === 'c') this.callbacks.onModeChange('cinematic');
    else if (key === 'f') this.callbacks.onModeChange('free');
    else if (key === 'd') {
      if (this.modeButtons.get('follow')?.classList.contains('active')) {
        this.callbacks.onCycleFollow();
      } else {
        this.callbacks.onModeChange('follow');
      }
    } else if (key === 'q') {
      this.callbacks.onCycleQuality();
    } else if (key === ' ') {
      e.preventDefault();
      const paused = this.callbacks.onTogglePlay();
      this.playBtn.textContent = paused ? 'Play' : 'Pause';
    } else if (key === 'p') {
      this.toggleStats();
    } else if (key === 'h') {
      this.toggleHud();
    } else if (/^[1-8]$/.test(key)) {
      this.callbacks.onJumpToShot(parseInt(key, 10) - 1);
    }
  }

  public setProgress(loaded: number, total: number, label: string): void {
    const pct = Math.round((loaded / Math.max(total, 1)) * 100);
    this.loadingBar.style.width = `${pct}%`;
    this.loadingStatus.textContent = `${label} (${pct}%)`;
  }

  public hideLoading(): void {
    this.loadingScreen.classList.add('hidden');
    window.setTimeout(() => {
      this.loadingScreen.style.display = 'none';
    }, 400);
  }

  public setCaption(kicker: string, title: string, subtitle: string): void {
    if (kicker !== this.lastKicker) {
      this.lastKicker = kicker;
      this.kickerEl.textContent = kicker;
    }
    if (title !== this.lastTitle) {
      this.lastTitle = title;
      this.titleEl.textContent = title;
    }
    if (subtitle !== this.lastSub) {
      this.lastSub = subtitle;
      this.subEl.textContent = subtitle;
    }
  }

  public configureTimeline(shots: Array<{ title: string }>, totalDuration: number): void {
    this.timelineBar.style.display = 'flex';
    this.scrubber.max = totalDuration.toFixed(1);
    this.shotPillsEl.innerHTML = '';
    this.shotPills = shots.map((s, idx) => {
      const btn = document.createElement('button');
      btn.className = 'shot-pill';
      btn.textContent = `${idx + 1}. ${s.title}`;
      btn.addEventListener('click', () => this.callbacks.onJumpToShot(idx));
      this.shotPillsEl.appendChild(btn);
      return btn;
    });
  }

  public setActiveMode(mode: CameraMode): void {
    this.modeButtons.forEach((btn, m) => {
      btn.classList.toggle('active', m === mode);
    });
    if (this.shotPills.length > 0) {
      this.timelineBar.style.display = mode === 'cinematic' ? 'flex' : 'none';
    }
    if (mode === 'free') {
      this.setCaption(
        'FREE ORBIT CAMERA',
        'Whispering Valley',
        'Drag to orbit · Right-drag to pan · Scroll to zoom · Press C for Cinematic',
      );
    } else if (mode === 'follow') {
      this.setCaption(
        'FOLLOW DEER CAMERA',
        'Herd Tracking',
        'Press D to cycle deer · Press C for Cinematic · Press F for Free Orbit',
      );
    }
  }

  public setQualityDisplay(level: QualityLevel, adaptive: boolean): void {
    const label = `Quality: ${level.toUpperCase()}${adaptive ? ' (Auto)' : ''} (Q)`;
    if (label !== this.lastQualityLabel) {
      this.lastQualityLabel = label;
      this.qualityBtn.textContent = label;
    }
  }

  public setFade(opacity: number): void {
    const rounded = Math.round(opacity * 100) / 100;
    if (rounded !== this.lastFade) {
      this.lastFade = rounded;
      this.fadeEl.style.opacity = rounded.toFixed(2);
    }
  }

  public toggleStats(force?: boolean): void {
    this.isStatsVisible = force !== undefined ? force : !this.isStatsVisible;
    this.statsEl.classList.toggle('visible', this.isStatsVisible);
    this.lastStatsUpdateMs = 0;
  }

  public toggleHud(): void {
    this.isHudHidden = !this.isHudHidden;
    this.hudRoot.classList.toggle('hud-hidden', this.isHudHidden);
  }

  private formatTime(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  public update(stats: EngineStats, nowMs = performance.now()): void {
    this.setQualityDisplay(stats.qualityLevel, stats.adaptiveQuality);

    // Throttle Stats DOM rebuild to 5 Hz (200ms) so HUD adds zero overhead
    if (this.isStatsVisible && nowMs - this.lastStatsUpdateMs >= 200) {
      this.lastStatsUpdateMs = nowMs;
      const qualTag = `${stats.qualityLevel.toUpperCase()}${stats.adaptiveQuality ? ' (Auto)' : ''}`;
      this.statsEl.innerHTML = [
        `FPS: ${stats.fps.toFixed(1)} | Avg: ${stats.avgFps.toFixed(1)} (${stats.frameTimeMs.toFixed(1)} ms)`,
        `Draw Calls: ${stats.drawCalls} | Tris: ${stats.triangles.toLocaleString()}`,
        `Grass Clumps: ${stats.activeGrassClumps.toLocaleString()} (${stats.activeGrassBlades.toLocaleString()} blades)`,
        `Visible Trees: ${stats.visibleTrees} (L0:${stats.visibleTreesLod0} L1:${stats.visibleTreesLod1} L2:${stats.visibleTreesLod2})`,
        `Quality: ${qualTag} | Mode: ${stats.cameraMode}`,
        `Mem: ${stats.geometries} geos · ${stats.textures} tex`,
      ].join('<br>');
    }

    if (stats.cinematicDuration > 0 && stats.cameraMode === 'cinematic') {
      if (!this.isScrubbing) {
        const val = stats.cinematicTime.toFixed(1);
        if (this.scrubber.value !== val) this.scrubber.value = val;
      }
      const timeStr = `${this.formatTime(stats.cinematicTime)} / ${this.formatTime(stats.cinematicDuration)}`;
      if (timeStr !== this.lastTimeText) {
        this.lastTimeText = timeStr;
        this.timeEl.textContent = timeStr;
      }
      if (stats.shotIndex !== this.lastShotIdx) {
        this.lastShotIdx = stats.shotIndex;
        this.shotPills.forEach((p, idx) => p.classList.toggle('active', idx === stats.shotIndex));
      }
    }
  }
}
