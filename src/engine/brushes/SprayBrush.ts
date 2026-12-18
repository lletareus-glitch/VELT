import { BrushSettings, StrokeSample, hexToRgb, rgba } from '../types';

/**
 * Realistic aerosol spray brush.
 * - Radial gaussian-like aerosol particle cloud + soft inner core mist
 * - Speed-aware: fast strokes produce a sparser, wider mist; slow strokes build dense pigment
 * - Dwell-aware: holding spray in one area deepens saturation smoothly without paint drips
 * - Uses a cached offscreen mist sprite per color for locked 60 FPS performance at 1080p/4K
 */
export class SprayBrush {
  private cachedColor = '';
  private mistSprite: HTMLCanvasElement;

  constructor() {
    this.mistSprite = document.createElement('canvas');
    this.mistSprite.width = 96;
    this.mistSprite.height = 96;
  }

  public beginStroke(): void {
    // Reserved for future per-stroke nozzle state
  }

  public endStroke(): void {
    // Reserved for future per-stroke cleanup
  }

  public paintPoint(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings,
    isInterpolatedStep: boolean
  ): void {
    const color = settings.color;
    this.ensureMistSprite(color);

    const rgb = hexToRgb(color);
    const speedNorm = Math.min(1, sample.speed / 1200); // 0 = still, 1 = very fast sweep
    const flow = settings.density * sample.intensity;
    const dwellBoost = Math.min(1, sample.dwell / 0.9);

    // Faster sweeps flare out slightly and thin out; dwelling tightens pigment core
    const radius = settings.size * (0.9 + speedNorm * 0.35 + dwellBoost * 0.14);

    ctx.save();

    // 1. Soft aerosol vapor core (cached GPU sprite)
    const mistAlpha =
      (isInterpolatedStep ? 0.055 : 0.095) *
      flow *
      (1.15 - speedNorm * 0.55) *
      (1 + dwellBoost * 0.65);

    if (mistAlpha > 0.004) {
      ctx.globalAlpha = Math.min(0.42, mistAlpha);
      const mistRadius = radius * (0.92 + dwellBoost * 0.18);
      ctx.drawImage(
        this.mistSprite,
        sample.x - mistRadius,
        sample.y - mistRadius,
        mistRadius * 2,
        mistRadius * 2
      );
    }

    // 2. Dense inner pigment buildup when moving slowly or dwelling
    if (dwellBoost > 0.08 && speedNorm < 0.35) {
      ctx.globalAlpha = Math.min(0.32, 0.07 * flow * (0.4 + dwellBoost));
      const coreRadius = radius * 0.48;
      ctx.drawImage(
        this.mistSprite,
        sample.x - coreRadius,
        sample.y - coreRadius,
        coreRadius * 2,
        coreRadius * 2
      );
    }

    // 3. Fine aerosol speckle & overspray micro-droplets
    const baseParticles = Math.round((14 + radius * 0.85) * flow * (1.2 - speedNorm * 0.65));
    const count = Math.max(4, Math.min(isInterpolatedStep ? 42 : 75, baseParticles));

    ctx.globalAlpha = 1;
    const radialExponent = 1.65 + dwellBoost * 0.5 - speedNorm * 0.4;

    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const u = Math.random();
      const dist = Math.pow(u, radialExponent) * radius * 1.18;
      const px = sample.x + Math.cos(angle) * dist;
      const py = sample.y + Math.sin(angle) * dist;

      const edgeFactor = 1 - Math.min(1, dist / (radius * 1.18));
      const alpha = (0.12 + edgeFactor * 0.52) * Math.min(1, flow * 1.15);
      const dotSize = 0.8 + Math.random() * (1.1 + edgeFactor * 1.45);

      ctx.fillStyle = rgba(rgb, alpha);
      ctx.fillRect(px - dotSize * 0.5, py - dotSize * 0.5, dotSize, dotSize);
    }

    // Occasional outer overspray flecks for authentic nozzle scatter
    const flecks = Math.max(1, Math.round(count * 0.12));
    for (let i = 0; i < flecks; i++) {
      const angle = Math.random() * Math.PI * 2;
      const dist = radius * (0.95 + Math.random() * 0.55);
      const px = sample.x + Math.cos(angle) * dist;
      const py = sample.y + Math.sin(angle) * dist;
      const fleckSize = 0.9 + Math.random() * 1.3;
      ctx.fillStyle = rgba(rgb, (0.14 + Math.random() * 0.25) * flow);
      ctx.fillRect(px, py, fleckSize, fleckSize);
    }

    ctx.restore();
  }

  private ensureMistSprite(color: string): void {
    if (this.cachedColor === color) return;
    this.cachedColor = color;
    const rgb = hexToRgb(color);
    const ctx = this.mistSprite.getContext('2d');
    if (!ctx) return;

    const size = this.mistSprite.width;
    const half = size / 2;
    ctx.clearRect(0, 0, size, size);

    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0, rgba(rgb, 0.95));
    grad.addColorStop(0.28, rgba(rgb, 0.62));
    grad.addColorStop(0.62, rgba(rgb, 0.2));
    grad.addColorStop(1, rgba(rgb, 0));

    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
}
