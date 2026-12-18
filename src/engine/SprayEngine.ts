import { getDesktopBridge } from '../desktop/bridge';
import { InputState, createEmptyClampEdges } from '../input/types';
import { HistoryManager } from './HistoryManager';
import { DiffuseBrush } from './brushes/DiffuseBrush';
import { EraserBrush } from './brushes/EraserBrush';
import { PencilBrush } from './brushes/PencilBrush';
import { RibbonBrush } from './brushes/RibbonBrush';
import { SprayBrush } from './brushes/SprayBrush';
import { StampBrush } from './brushes/StampBrush';
import { TextBrush } from './brushes/TextBrush';
import {
  BrushSettings,
  DEFAULT_TEXT_PHRASE,
  EngineCallbacks,
  GRAFFITI_PALETTE,
  StrokeSample,
  WallTheme,
  hexToRgb,
  rgba,
} from './types';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export class SprayEngine {
  private wallCanvas: HTMLCanvasElement;
  private paintCanvas: HTMLCanvasElement;
  private overlayCanvas: HTMLCanvasElement;

  private wallCtx: CanvasRenderingContext2D;
  private paintCtx: CanvasRenderingContext2D;
  private overlayCtx: CanvasRenderingContext2D;

  private dpr = 1;
  private width = 1920;
  private height = 1080;
  private wallTheme: WallTheme = 'gallery';

  private history = new HistoryManager(30);
  private sprayBrush = new SprayBrush();
  private ribbonBrush = new RibbonBrush();
  private diffuseBrush = new DiffuseBrush();
  private pencilBrush = new PencilBrush();
  private textBrush = new TextBrush();
  private stampBrush = new StampBrush();
  private eraserBrush = new EraserBrush();

  private settings: BrushSettings = {
    tool: 'spray',
    color: GRAFFITI_PALETTE[1].hex, // Signal Vermilion
    size: 36,
    density: 0.78,
    textPhrase: DEFAULT_TEXT_PHRASE,
    stampType: 'star',
  };

  private callbacks: EngineCallbacks;
  private inputQueue: InputState[] = [];
  private latestInput: InputState = {
    x: 960,
    y: 540,
    normX: 0.5,
    normY: 0.5,
    isSpraying: false,
    intensity: 1,
    isHovering: false,
    isClamped: false,
    clampEdges: createEmptyClampEdges(),
    source: 'pointer',
    timestamp: performance.now(),
  };

  private isDrawing = false;
  private ignoreUntilSprayRelease = false;
  private strokeEmitted = false;
  private hasPaintOnCanvas = false;
  private prevDrawX = 0;
  private prevDrawY = 0;
  private prevDrawTime = 0;
  private dwellTime = 0;
  private dwellAccum = 0;
  private dwellAnchorX = 0;
  private dwellAnchorY = 0;

  // Calibration pulse animation on overlay
  private calibrationPulseTime = 0;

  // Animation loop & FPS metrics
  private rafId: number | null = null;
  private lastFrameTime = performance.now();
  private fpsFrames = 0;
  private fpsLastReport = performance.now();

  constructor(
    wallCanvas: HTMLCanvasElement,
    paintCanvas: HTMLCanvasElement,
    overlayCanvas: HTMLCanvasElement,
    callbacks: EngineCallbacks = {}
  ) {
    this.wallCanvas = wallCanvas;
    this.paintCanvas = paintCanvas;
    this.overlayCanvas = overlayCanvas;
    this.callbacks = callbacks;

    const wallCtx = wallCanvas.getContext('2d', { alpha: false });
    const paintCtx = paintCanvas.getContext('2d', { willReadFrequently: false });
    const overlayCtx = overlayCanvas.getContext('2d');

    if (!wallCtx || !paintCtx || !overlayCtx) {
      throw new Error('Failed to initialize 2D canvas contexts.');
    }

    this.wallCtx = wallCtx;
    this.paintCtx = paintCtx;
    this.overlayCtx = overlayCtx;

    this.resize(window.innerWidth, window.innerHeight, false);
    this.history.init(this.paintCanvas);
    this.emitHistoryState();
  }

  public start(): void {
    if (this.rafId !== null) return;
    this.lastFrameTime = performance.now();
    this.rafId = requestAnimationFrame(this.loop);
  }

  public stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public dispose(): void {
    this.stop();
    this.finishStrokeSilently();
    this.history.clear();
  }

  public resize(cssWidth: number, cssHeight: number, preserveArtwork = true): void {
    // Ignore zero-sized minimized/hidden viewports so existing artwork is never destroyed to 1x1
    if (cssWidth <= 0 || cssHeight <= 0) return;
    const nextW = Math.floor(cssWidth);
    const nextH = Math.floor(cssHeight);
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);

    if (
      preserveArtwork &&
      nextW === this.width &&
      nextH === this.height &&
      nextDpr === this.dpr &&
      this.paintCanvas.width === Math.round(nextW * nextDpr)
    ) {
      return;
    }

    let backup: HTMLCanvasElement | null = null;
    if (preserveArtwork && this.paintCanvas.width > 0 && this.paintCanvas.height > 0) {
      backup = document.createElement('canvas');
      backup.width = this.paintCanvas.width;
      backup.height = this.paintCanvas.height;
      const bCtx = backup.getContext('2d');
      bCtx?.drawImage(this.paintCanvas, 0, 0);
    }

    this.width = nextW;
    this.height = nextH;
    this.dpr = nextDpr;

    const pixelW = Math.round(nextW * nextDpr);
    const pixelH = Math.round(nextH * nextDpr);

    for (const c of [this.wallCanvas, this.paintCanvas, this.overlayCanvas]) {
      c.width = pixelW;
      c.height = pixelH;
      c.style.width = `${nextW}px`;
      c.style.height = `${nextH}px`;
    }

    this.wallCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.paintCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.overlayCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    this.renderWallBackground();

    if (backup) {
      this.paintCtx.save();
      this.paintCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.paintCtx.drawImage(backup, 0, 0, pixelW, pixelH);
      this.paintCtx.restore();
      backup.width = 0;
      backup.height = 0;
    }
  }

  public getViewportSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  public getSettings(): BrushSettings {
    return { ...this.settings };
  }

  public updateSettings(patch: Partial<BrushSettings>): void {
    if (this.isDrawing && patch.tool && patch.tool !== this.settings.tool) {
      this.endStroke();
    }
    this.settings = {
      ...this.settings,
      ...patch,
      size: clamp(Number.isFinite(patch.size) ? patch.size! : this.settings.size, 4, 140),
      density: clamp(Number.isFinite(patch.density) ? patch.density! : this.settings.density, 0.1, 1.0),
    };
  }

  public getWallTheme(): WallTheme {
    return this.wallTheme;
  }

  public setWallTheme(theme: WallTheme): void {
    if (this.wallTheme === theme) return;
    this.wallTheme = theme;
    this.renderWallBackground();
  }

  public pushInput(state: InputState): void {
    if (
      !Number.isFinite(state.x) ||
      !Number.isFinite(state.y) ||
      !Number.isFinite(state.intensity) ||
      !Number.isFinite(state.timestamp)
    ) {
      return;
    }
    this.latestInput = state;
    // Cap queue while preserving isSpraying edge transitions so strokes never merge
    if (this.inputQueue.length > 240) {
      const preserved: InputState[] = [];
      let prevSpray = this.isDrawing;
      const keepTailFrom = this.inputQueue.length - 120;
      for (let i = 0; i < keepTailFrom; i++) {
        const item = this.inputQueue[i];
        if (item.isSpraying !== prevSpray) {
          preserved.push(item);
          prevSpray = item.isSpraying;
        }
      }
      this.inputQueue = preserved.concat(this.inputQueue.slice(keepTailFrom));
    }
    this.inputQueue.push(state);
  }

  public triggerCalibrationPulse(): void {
    this.calibrationPulseTime = 0.75;
  }

  public undo(): boolean {
    if (this.isDrawing) {
      // Cancel only the in-progress stroke without wiping the previously completed one
      this.finishStrokeSilently();
      this.ignoreUntilSprayRelease = true;
      const restored = this.history.restoreCurrent(this.paintCanvas);
      this.hasPaintOnCanvas = this.history.getUndoCount() > 0;
      return restored;
    }
    const ok = this.history.undo(this.paintCanvas);
    if (ok) {
      this.hasPaintOnCanvas = this.history.getUndoCount() > 0;
      this.emitHistoryState();
    }
    return ok;
  }

  public redo(): boolean {
    this.finishStrokeSilently();
    const ok = this.history.redo(this.paintCanvas);
    if (ok) {
      this.hasPaintOnCanvas = true;
      this.emitHistoryState();
    }
    return ok;
  }

  public clearCanvas(): void {
    const wasDrawing = this.isDrawing;
    this.finishStrokeSilently();
    if (!wasDrawing && !this.hasPaintOnCanvas) return;

    this.paintCtx.save();
    this.paintCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.paintCtx.clearRect(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    this.paintCtx.restore();

    this.hasPaintOnCanvas = false;
    this.history.push(this.paintCanvas);
    this.emitHistoryState();
  }

  /**
   * Exports Wall + Paint layers to PNG (explicitly omitting the cursor/reticle overlay layer).
   * In Electron desktop mode saves directly to the configured local Exports/ folder on disk;
   * in plain browser mode falls back to standard PNG download.
   */
  public async exportPng(): Promise<{
    filename: string;
    fullPath?: string;
    exportDir?: string;
    pngCount?: number;
    savedToDisk: boolean;
  }> {
    const out = document.createElement('canvas');
    out.width = this.paintCanvas.width;
    out.height = this.paintCanvas.height;
    const ctx = out.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create export context.');
    }

    ctx.drawImage(this.wallCanvas, 0, 0);
    ctx.drawImage(this.paintCanvas, 0, 0);

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const filename = `velt-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`;

    const desktop = getDesktopBridge();
    if (desktop) {
      try {
        const dataUrl = out.toDataURL('image/png');
        const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
        const result = await desktop.savePng(base64, filename);
        return {
          filename: result.filename,
          fullPath: result.fullPath,
          exportDir: result.exportDir,
          pngCount: result.pngCount,
          savedToDisk: true,
        };
      } finally {
        out.width = 0;
        out.height = 0;
      }
    }

    return new Promise((resolve, reject) => {
      out.toBlob((blob) => {
        out.width = 0;
        out.height = 0;
        if (!blob) {
          reject(new Error('PNG export failed.'));
          return;
        }
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
        resolve({ filename, savedToDisk: false });
      }, 'image/png');
    });
  }

  private loop = (now: number): void => {
    try {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;

      // 1. Process all queued input samples with full path interpolation
      let processedAnySprayMove = false;
      if (this.inputQueue.length > 0) {
        const batch = this.inputQueue;
        this.inputQueue = [];
        for (const sample of batch) {
          if (this.handleInputSample(sample)) {
            processedAnySprayMove = true;
          }
        }
      }

      // 2. Stationary dwell spray/diffuse buildup on fixed 60 Hz accumulator (independent of monitor Hz)
      if (this.isDrawing && !processedAnySprayMove) {
        this.handleStationaryDwell(dt, now);
      }

      // 3. Advance overlay animations & redraw cursor/reticle + clamp edge indicators
      if (this.calibrationPulseTime > 0) {
        this.calibrationPulseTime = Math.max(0, this.calibrationPulseTime - dt);
      }
      this.renderOverlay(now);

      // 4. FPS tracking
      this.fpsFrames++;
      if (now - this.fpsLastReport >= 500) {
        const fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsLastReport));
        this.callbacks.onFpsUpdate?.(fps);
        this.fpsFrames = 0;
        this.fpsLastReport = now;
      }
    } catch (err) {
      console.error('[VELT Engine] Render frame error:', err);
    } finally {
      if (this.rafId !== null) {
        this.rafId = requestAnimationFrame(this.loop);
      }
    }
  };

  private handleInputSample(input: InputState): boolean {
    if (this.ignoreUntilSprayRelease) {
      if (!input.isSpraying) {
        this.ignoreUntilSprayRelease = false;
      }
      return false;
    }

    if (input.isSpraying && !this.isDrawing) {
      this.beginStroke(input);
      return true;
    }

    if (input.isSpraying && this.isDrawing) {
      this.continueStroke(input);
      return true;
    }

    if (!input.isSpraying && this.isDrawing) {
      this.endStroke();
      return false;
    }

    return false;
  }

  private beginStroke(input: InputState): void {
    this.isDrawing = true;
    this.strokeEmitted = this.settings.tool !== 'text';
    this.prevDrawX = input.x;
    this.prevDrawY = input.y;
    this.prevDrawTime = input.timestamp;
    this.dwellTime = 0;
    this.dwellAccum = 0;
    this.dwellAnchorX = input.x;
    this.dwellAnchorY = input.y;

    const initialSample: StrokeSample = {
      x: input.x,
      y: input.y,
      speed: 0,
      intensity: input.intensity,
      dt: 0.016,
      dwell: 0,
    };

    switch (this.settings.tool) {
      case 'spray':
        this.sprayBrush.beginStroke();
        this.sprayBrush.paintPoint(this.paintCtx, initialSample, this.settings, false);
        break;
      case 'ribbon':
        this.ribbonBrush.beginStroke(initialSample, this.settings, this.paintCtx);
        break;
      case 'diffuse':
        this.diffuseBrush.paintPoint(this.paintCtx, initialSample, this.settings, false);
        break;
      case 'pencil':
        this.pencilBrush.beginStroke(this.paintCtx, initialSample, this.settings);
        break;
      case 'text':
        this.textBrush.beginStroke(initialSample);
        break;
      case 'stamp':
        this.stampBrush.beginStroke(this.paintCtx, initialSample, this.settings);
        break;
      case 'eraser':
        this.eraserBrush.beginStroke(this.paintCtx, initialSample, this.settings);
        break;
    }
  }

  private continueStroke(input: InputState): void {
    const dx = input.x - this.prevDrawX;
    const dy = input.y - this.prevDrawY;
    const dist = Math.hypot(dx, dy);
    const dt = Math.max(0.004, Math.min(0.1, (input.timestamp - this.prevDrawTime) / 1000));
    const speed = dist / dt;

    // Update dwell accumulation relative to local neighborhood
    const anchorDist = Math.hypot(input.x - this.dwellAnchorX, input.y - this.dwellAnchorY);
    if (anchorDist < Math.max(10, this.settings.size * 0.42)) {
      this.dwellTime = Math.min(2.5, this.dwellTime + dt);
    } else {
      this.dwellTime = Math.max(0, this.dwellTime * Math.exp(-dist / Math.max(14, this.settings.size * 1.1)));
      this.dwellAnchorX = input.x;
      this.dwellAnchorY = input.y;
    }

    if (dist < 0.25) {
      this.prevDrawTime = input.timestamp;
      return;
    }

    // Adaptive interpolation step spacing so fast strokes never break into dots
    const spacing = this.getInterpolationSpacing();
    const steps = Math.max(1, Math.min(256, Math.ceil(dist / spacing)));

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const sx = this.prevDrawX + dx * t;
      const sy = this.prevDrawY + dy * t;
      const isLast = i === steps;

      const sample: StrokeSample = {
        x: sx,
        y: sy,
        speed,
        intensity: input.intensity,
        dt: dt / steps,
        dwell: this.dwellTime,
      };

      switch (this.settings.tool) {
        case 'spray':
          this.sprayBrush.paintPoint(this.paintCtx, sample, this.settings, !isLast);
          break;
        case 'ribbon':
          this.ribbonBrush.strokeMove(this.paintCtx, sample, this.settings);
          break;
        case 'diffuse':
          this.diffuseBrush.paintPoint(this.paintCtx, sample, this.settings, !isLast);
          break;
        case 'pencil':
          this.pencilBrush.strokeMove(this.paintCtx, sample, this.settings);
          break;
        case 'text':
          if (this.textBrush.strokeMove(this.paintCtx, sample, this.settings)) {
            this.strokeEmitted = true;
          }
          break;
        case 'stamp':
          this.stampBrush.strokeMove(this.paintCtx, sample, this.settings);
          break;
        case 'eraser':
          this.eraserBrush.strokeMove(this.paintCtx, sample, this.settings);
          break;
      }
    }

    this.prevDrawX = input.x;
    this.prevDrawY = input.y;
    this.prevDrawTime = input.timestamp;
  }

  private handleStationaryDwell(dt: number, now: number): void {
    this.dwellTime = Math.min(2.5, this.dwellTime + dt);
    this.prevDrawTime = now;

    if (this.settings.tool !== 'spray' && this.settings.tool !== 'diffuse') {
      return;
    }

    // Fixed 60 Hz step accumulator so 120/144/240 Hz monitors match 60 Hz paint buildup
    const fixedStep = 1 / 60;
    this.dwellAccum += dt;
    let ticks = 0;
    while (this.dwellAccum >= fixedStep && ticks < 3) {
      this.dwellAccum -= fixedStep;
      ticks++;

      const sample: StrokeSample = {
        x: this.prevDrawX,
        y: this.prevDrawY,
        speed: 0,
        intensity: this.latestInput.intensity,
        dt: fixedStep,
        dwell: this.dwellTime,
      };

      if (this.settings.tool === 'spray') {
        this.sprayBrush.paintPoint(this.paintCtx, sample, this.settings, false);
      } else if (this.settings.tool === 'diffuse') {
        this.diffuseBrush.paintPoint(this.paintCtx, sample, this.settings, false);
      }
      this.strokeEmitted = true;
    }
  }

  private endStroke(): void {
    if (!this.isDrawing) return;
    this.isDrawing = false;

    switch (this.settings.tool) {
      case 'spray':
        this.sprayBrush.endStroke();
        break;
      case 'ribbon':
        this.ribbonBrush.endStroke();
        break;
      case 'pencil':
        this.pencilBrush.endStroke(this.paintCtx, this.settings);
        break;
      case 'text':
        this.textBrush.endStroke();
        break;
      case 'stamp':
        this.stampBrush.endStroke();
        break;
      case 'eraser':
        this.eraserBrush.endStroke(this.paintCtx, this.settings);
        break;
      default:
        break;
    }

    if (this.strokeEmitted) {
      if (this.settings.tool !== 'eraser') {
        this.hasPaintOnCanvas = true;
      }
      this.history.push(this.paintCanvas);
      this.emitHistoryState();
    }
  }

  private finishStrokeSilently(): void {
    if (!this.isDrawing) return;
    this.isDrawing = false;
    this.sprayBrush.endStroke();
    this.ribbonBrush.endStroke();
    this.pencilBrush.endStroke(this.paintCtx, this.settings);
    this.textBrush.endStroke();
    this.stampBrush.endStroke();
    this.eraserBrush.endStroke(this.paintCtx, this.settings);
  }

  private getInterpolationSpacing(): number {
    switch (this.settings.tool) {
      case 'spray':
        return Math.max(2.5, this.settings.size * 0.16);
      case 'diffuse':
        return Math.max(3.5, this.settings.size * 0.22);
      case 'ribbon':
        return Math.max(2.5, this.settings.size * 0.14);
      case 'pencil':
        return 3.5;
      case 'text':
        return 3.0;
      case 'stamp':
        return 10.0;
      case 'eraser':
        return 3.5;
    }
  }

  private emitHistoryState(): void {
    this.callbacks.onHistoryChange?.(
      this.history.canUndo(),
      this.history.canRedo(),
      this.history.getUndoCount()
    );
  }

  /**
   * Renders the bright white gallery exhibition wall background layer once per theme/resize.
   */
  private renderWallBackground(): void {
    const ctx = this.wallCtx;
    const w = this.width;
    const h = this.height;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    if (this.wallTheme === 'pure') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
      return;
    }

    // Soft overhead gallery lighting gradient
    const grad = ctx.createRadialGradient(
      w * 0.5,
      h * 0.36,
      Math.min(w, h) * 0.06,
      w * 0.5,
      h * 0.5,
      Math.hypot(w, h) * 0.68
    );

    if (this.wallTheme === 'concrete') {
      grad.addColorStop(0, '#F1F2EE');
      grad.addColorStop(0.55, '#E7E9E4');
      grad.addColorStop(1, '#D8DBD5');
    } else {
      // 'gallery' default: crisp architectural warm gallery white
      grad.addColorStop(0, '#FFFFFF');
      grad.addColorStop(0.62, '#FAF9F6');
      grad.addColorStop(1, '#F0EFEA');
    }

    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle tileable fine architectural plaster / paper grain (zero per-frame cost)
    const tile = document.createElement('canvas');
    tile.width = 160;
    tile.height = 160;
    const tCtx = tile.getContext('2d');
    if (tCtx) {
      const img = tCtx.createImageData(160, 160);
      const data = img.data;
      const strength = this.wallTheme === 'concrete' ? 24 : 10;
      for (let i = 0; i < data.length; i += 4) {
        const v = 128 + Math.floor((Math.random() - 0.5) * strength * 2);
        data[i] = v;
        data[i + 1] = v;
        data[i + 2] = v - 2;
        data[i + 3] = this.wallTheme === 'concrete' ? 18 : 8;
      }
      tCtx.putImageData(img, 0, 0);

      if (this.wallTheme === 'concrete') {
        for (let k = 0; k < 20; k++) {
          const px = Math.random() * 160;
          const py = Math.random() * 160;
          const pr = 16 + Math.random() * 44;
          const pGrad = tCtx.createRadialGradient(px, py, 0, px, py, pr);
          const tone = k % 2 === 0 ? '255,255,255' : '60,66,78';
          pGrad.addColorStop(0, `rgba(${tone}, 0.04)`);
          pGrad.addColorStop(1, `rgba(${tone}, 0)`);
          tCtx.fillStyle = pGrad;
          tCtx.fillRect(0, 0, 160, 160);
        }
      }

      const pattern = ctx.createPattern(tile, 'repeat');
      if (pattern) {
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, w, h);
      }
      tile.width = 0;
      tile.height = 0;
    }

    // Ultra-subtle Swiss architectural dot grid in Gallery mode
    if (this.wallTheme === 'gallery') {
      ctx.fillStyle = 'rgba(17, 19, 24, 0.065)';
      const step = 44;
      for (let y = step; y < h; y += step) {
        for (let x = step; x < w; x += step) {
          ctx.fillRect(x, y, 1.4, 1.4);
        }
      }
    }

    ctx.restore();
  }

  /**
   * Renders the non-exported HUD overlay layer:
   * - Active cursor / spray nozzle reticle
   * - Edge clamp indicators for external/IMU controllers
   * - Center calibration ripple animation
   */
  private renderOverlay(now: number): void {
    const ctx = this.overlayCtx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // 1. Center calibration confirmation ripple (high-contrast Swiss target on white wall)
    if (this.calibrationPulseTime > 0) {
      const progress = 1 - this.calibrationPulseTime / 0.75;
      const cx = this.width * 0.5;
      const cy = this.height * 0.5;
      const radius = 14 + progress * 95;
      const alpha = (1 - progress) * 0.9;

      ctx.save();
      ctx.strokeStyle = `rgba(255, 59, 29, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();

      const cross = 18;
      ctx.strokeStyle = `rgba(17, 19, 24, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(cx - cross, cy);
      ctx.lineTo(cx + cross, cy);
      ctx.moveTo(cx, cy - cross);
      ctx.lineTo(cx, cy + cross);
      ctx.stroke();

      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#111318';
      ctx.fillRect(cx - 66, cy - 42, 132, 20);
      ctx.font = '600 10.5px "Cascadia Mono", "Consolas", monospace';
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('ZERO CALIBRATED', cx, cy - 32);
      ctx.restore();
    }

    const input = this.latestInput;

    // 2. Clamp Edge Visual Indicator when external/IMU coordinates exceed screen bounds
    if (input.isClamped) {
      this.renderClampEdgeIndicators(ctx, input);
    }

    // 3. Cursor / Spray Nozzle Reticle
    if (input.isHovering) {
      this.renderReticle(ctx, input, now);
    }

    ctx.restore();
  }

  private renderClampEdgeIndicators(ctx: CanvasRenderingContext2D, input: InputState): void {
    const edges = input.clampEdges;
    const w = this.width;
    const h = this.height;
    const thickness = 18;

    const drawEdgeGlow = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      rx: number,
      ry: number,
      rw: number,
      rh: number,
      strength: number
    ) => {
      const alpha = Math.min(0.7, 0.24 + strength * 1.15);
      const grad = ctx.createLinearGradient(x0, y0, x1, y1);
      grad.addColorStop(0, `rgba(255, 59, 29, ${alpha.toFixed(3)})`);
      grad.addColorStop(0.45, `rgba(255, 59, 29, ${(alpha * 0.26).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(255, 59, 29, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(rx, ry, rw, rh);
    };

    if (edges.left) {
      drawEdgeGlow(0, 0, thickness * 2.4, 0, 0, 0, thickness * 2.4, h, edges.overshootX);
      ctx.fillStyle = '#FF3B1D';
      ctx.fillRect(0, Math.max(0, input.y - 44), 4, 88);
    }
    if (edges.right) {
      drawEdgeGlow(w, 0, w - thickness * 2.4, 0, w - thickness * 2.4, 0, thickness * 2.4, h, edges.overshootX);
      ctx.fillStyle = '#FF3B1D';
      ctx.fillRect(w - 4, Math.max(0, input.y - 44), 4, 88);
    }
    if (edges.top) {
      drawEdgeGlow(0, 0, 0, thickness * 2.4, 0, 0, w, thickness * 2.4, edges.overshootY);
      ctx.fillStyle = '#FF3B1D';
      ctx.fillRect(Math.max(0, input.x - 44), 0, 88, 4);
    }
    if (edges.bottom) {
      drawEdgeGlow(0, h, 0, h - thickness * 2.4, 0, h - thickness * 2.4, w, thickness * 2.4, edges.overshootY);
      ctx.fillStyle = '#FF3B1D';
      ctx.fillRect(Math.max(0, input.x - 44), h - 4, 88, 4);
    }
  }

  private renderReticle(ctx: CanvasRenderingContext2D, input: InputState, now: number): void {
    const x = input.x;
    const y = input.y;
    const rgb = hexToRgb(this.settings.color);
    const pulse = input.isSpraying ? 1 + Math.sin(now * 0.025) * 0.07 : 1;

    // Preview stencil silhouette for STAMP mode
    if (this.settings.tool === 'stamp') {
      this.stampBrush.drawPreview(ctx, x, y, this.settings);
    }

    const displayRadius =
      this.settings.tool === 'pencil'
        ? Math.max(5, this.settings.size * 0.18)
        : this.settings.tool === 'diffuse'
          ? this.settings.size * 1.15
          : this.settings.tool === 'eraser'
            ? Math.max(4, this.settings.size * 0.85)
            : this.settings.size;

    const r = displayRadius * pulse;

    ctx.save();

    if (this.settings.tool === 'eraser') {
      // Clean solid eraser outline
      ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = input.isClamped ? '#FF3B1D' : 'rgba(17, 19, 24, 0.85)';
      ctx.lineWidth = input.isSpraying ? 2 : 1.5;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();

      ctx.restore();
      return;
    }

    // Dual-contrast outer halo so reticle stays razor-sharp on both white wall and dark paint
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    // Soft colored aura when spraying
    if (input.isSpraying) {
      ctx.strokeStyle = rgba(rgb, 0.42);
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(x, y, r + 5, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Outer dashed or solid nozzle ring
    const isLightPaint = rgb.r * 0.299 + rgb.g * 0.587 + rgb.b * 0.114 > 220;
    ctx.strokeStyle = input.isClamped
      ? '#FF3B1D'
      : input.isSpraying
        ? isLightPaint
          ? 'rgba(17, 19, 24, 0.9)'
          : rgba(rgb, 0.95)
        : 'rgba(17, 19, 24, 0.72)';
    ctx.lineWidth = input.isSpraying ? 1.8 : 1.3;
    if (this.settings.tool === 'spray' || this.settings.tool === 'diffuse') {
      ctx.setLineDash([5, 4]);
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Dual-contrast precision crosshair ticks
    const tickInner = Math.max(4, Math.min(10, r * 0.25));
    const tickOuter = tickInner + (input.source === 'controller' ? 9 : 6);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(x - tickOuter, y);
    ctx.lineTo(x - tickInner, y);
    ctx.moveTo(x + tickInner, y);
    ctx.lineTo(x + tickOuter, y);
    ctx.moveTo(x, y - tickOuter);
    ctx.lineTo(x, y - tickInner);
    ctx.moveTo(x, y + tickInner);
    ctx.lineTo(x, y + tickOuter);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(17, 19, 24, 0.82)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(x - tickOuter, y);
    ctx.lineTo(x - tickInner, y);
    ctx.moveTo(x + tickInner, y);
    ctx.lineTo(x + tickOuter, y);
    ctx.moveTo(x, y - tickOuter);
    ctx.lineTo(x, y - tickInner);
    ctx.moveTo(x, y + tickInner);
    ctx.lineTo(x, y + tickOuter);
    ctx.stroke();

    // Center color dot with dark crisp outline (visible even if white paint is selected)
    ctx.fillStyle = this.settings.color;
    ctx.beginPath();
    ctx.arc(x, y, input.isSpraying ? 3.8 : 3.0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(17, 19, 24, 0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Intensity arc around center when using variable pressure/external controller
    if (input.source === 'controller' || input.intensity < 0.99) {
      const arcR = Math.max(11, r * 0.42);
      ctx.strokeStyle = isLightPaint ? '#111318' : rgba(rgb, 0.9);
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(x, y, arcR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * input.intensity);
      ctx.stroke();
    }

    // Clamp warning pill near reticle when hitting bounds
    if (input.isClamped) {
      const labelX = clamp(x, 66, this.width - 66);
      const labelY = y < 44 ? y + r + 20 : y - r - 14;
      ctx.font = '600 10px "Cascadia Mono", "Consolas", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#111318';
      ctx.fillRect(labelX - 40, labelY - 10, 80, 20);
      ctx.strokeStyle = '#FF3B1D';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(labelX - 40, labelY - 10, 80, 20);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText('EDGE CLAMP', labelX, labelY);
    }

    ctx.restore();
  }
}
