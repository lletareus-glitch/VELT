import { BrushSettings, StrokeSample, hexToRgb, rgba } from '../types';

/**
 * Crisp, solid, gapless marker/pencil line using quadratic Bezier midpoint smoothing.
 */
export class PencilBrush {
  private lastPoint: { x: number; y: number } | null = null;
  private lastMid: { x: number; y: number } | null = null;
  private lastIntensity = 1;

  public beginStroke(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings
  ): void {
    this.lastPoint = { x: sample.x, y: sample.y };
    this.lastMid = { x: sample.x, y: sample.y };
    this.lastIntensity = sample.intensity;

    const width = this.computeWidth(settings, sample.intensity);
    const rgb = hexToRgb(settings.color);
    const alpha = Math.min(1, 0.45 + settings.density * 0.55);

    ctx.save();
    ctx.fillStyle = rgba(rgb, alpha);
    ctx.beginPath();
    ctx.arc(sample.x, sample.y, width * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  public strokeMove(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings
  ): void {
    if (!this.lastPoint || !this.lastMid) {
      this.beginStroke(ctx, sample, settings);
      return;
    }

    const midX = (this.lastPoint.x + sample.x) * 0.5;
    const midY = (this.lastPoint.y + sample.y) * 0.5;

    const width = this.computeWidth(settings, sample.intensity);
    const rgb = hexToRgb(settings.color);
    const alpha = Math.min(1, 0.45 + settings.density * 0.55);

    ctx.save();
    ctx.strokeStyle = rgba(rgb, alpha);
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    ctx.moveTo(this.lastMid.x, this.lastMid.y);
    ctx.quadraticCurveTo(this.lastPoint.x, this.lastPoint.y, midX, midY);
    ctx.stroke();
    ctx.restore();

    this.lastPoint = { x: sample.x, y: sample.y };
    this.lastMid = { x: midX, y: midY };
    this.lastIntensity = sample.intensity;
  }

  public endStroke(ctx: CanvasRenderingContext2D, settings: BrushSettings): void {
    if (
      this.lastPoint &&
      this.lastMid &&
      (this.lastPoint.x !== this.lastMid.x || this.lastPoint.y !== this.lastMid.y)
    ) {
      const rgb = hexToRgb(settings.color);
      const alpha = Math.min(1, 0.45 + settings.density * 0.55);
      ctx.save();
      ctx.strokeStyle = rgba(rgb, alpha);
      ctx.lineWidth = this.computeWidth(settings, this.lastIntensity);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(this.lastMid.x, this.lastMid.y);
      ctx.lineTo(this.lastPoint.x, this.lastPoint.y);
      ctx.stroke();
      ctx.restore();
    }

    this.lastPoint = null;
    this.lastMid = null;
  }

  private computeWidth(settings: BrushSettings, intensity: number): number {
    // Pencil line stays crisp and precise relative to overall brush slider
    return Math.max(1.5, settings.size * 0.24 * (0.65 + intensity * 0.35));
  }
}
