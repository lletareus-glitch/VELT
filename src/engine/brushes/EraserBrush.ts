import { BrushSettings, StrokeSample } from '../types';

/**
 * Clean, gapless eraser operating in `destination-out` mode on the paint layer,
 * preserving the underlying white gallery wall texture untouched.
 */
export class EraserBrush {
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

    const radius = this.computeRadius(settings, sample.intensity);

    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = 'rgba(0, 0, 0, 1)';
    ctx.beginPath();
    ctx.arc(sample.x, sample.y, radius, 0, Math.PI * 2);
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
    const diameter = this.computeRadius(settings, sample.intensity) * 2;

    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0, 0, 0, 1)';
    ctx.lineWidth = diameter;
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
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0, 0, 0, 1)';
      ctx.lineWidth = this.computeRadius(settings, this.lastIntensity) * 2;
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

  private computeRadius(settings: BrushSettings, intensity: number): number {
    return Math.max(4, settings.size * 0.85 * (0.7 + intensity * 0.3));
  }
}
