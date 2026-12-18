import { BrushSettings, StampType, StrokeSample, hexToRgb, rgba } from '../types';

/**
 * Quick graffiti stencil stamp tool (star, bolt, crown, heart, arrow, splatter).
 * Places crisp stencil silhouettes surrounded by organic spray overspray.
 */
export class StampBrush {
  private lastStampX = 0;
  private lastStampY = 0;
  private stamped = false;

  public beginStroke(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings
  ): void {
    this.drawStencil(ctx, sample.x, sample.y, settings, sample.intensity);
    this.lastStampX = sample.x;
    this.lastStampY = sample.y;
    this.stamped = true;
  }

  public strokeMove(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings
  ): void {
    if (!this.stamped) {
      this.beginStroke(ctx, sample, settings);
      return;
    }

    // Allow dragging to stamp repeated icons at clean spacing
    const spacing = Math.max(36, settings.size * 2.2);
    const dist = Math.hypot(sample.x - this.lastStampX, sample.y - this.lastStampY);
    if (dist >= spacing) {
      this.drawStencil(ctx, sample.x, sample.y, settings, sample.intensity);
      this.lastStampX = sample.x;
      this.lastStampY = sample.y;
    }
  }

  public endStroke(): void {
    this.stamped = false;
  }

  public drawPreview(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    settings: BrushSettings
  ): void {
    const r = Math.max(18, settings.size * 1.15);
    const rgb = hexToRgb(settings.color);
    const isLight = rgb.r * 0.299 + rgb.g * 0.587 + rgb.b * 0.114 > 220;

    ctx.save();
    ctx.translate(x, y);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.lineWidth = 3;
    this.traceShapePath(ctx, settings.stampType, r);
    ctx.stroke();

    ctx.strokeStyle = isLight ? 'rgba(17, 19, 24, 0.78)' : settings.color;
    ctx.globalAlpha = 0.82;
    ctx.lineWidth = 1.5;
    this.traceShapePath(ctx, settings.stampType, r);
    ctx.stroke();
    ctx.restore();
  }

  private drawStencil(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    settings: BrushSettings,
    intensity: number
  ): void {
    const rgb = hexToRgb(settings.color);
    const r = Math.max(18, settings.size * 1.15);
    const alpha = Math.min(0.98, (0.45 + settings.density * 0.55) * (0.7 + intensity * 0.3));
    const tilt = (Math.random() - 0.5) * 0.24;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(tilt);

    // 1. Soft stencil overspray glow
    ctx.shadowColor = rgba(rgb, alpha * 0.65);
    ctx.shadowBlur = Math.max(10, r * 0.45);
    ctx.fillStyle = rgba(rgb, alpha * 0.92);
    this.traceShapePath(ctx, settings.stampType, r);
    ctx.fill();

    // 2. Crisp core fill
    ctx.shadowBlur = 0;
    ctx.fillStyle = rgba(rgb, alpha);
    this.traceShapePath(ctx, settings.stampType, r * 0.96);
    ctx.fill();

    // 3. Stencil edge aerosol scatter
    const scatterCount = Math.round(28 + r * 0.9);
    for (let i = 0; i < scatterCount; i++) {
      const a = Math.random() * Math.PI * 2;
      const d = r * (0.65 + Math.random() * 0.72);
      const sz = 0.9 + Math.random() * 1.6;
      ctx.fillStyle = rgba(rgb, alpha * (0.14 + Math.random() * 0.32));
      ctx.fillRect(Math.cos(a) * d, Math.sin(a) * d, sz, sz);
    }

    ctx.restore();
  }

  private traceShapePath(ctx: CanvasRenderingContext2D, type: StampType, r: number): void {
    ctx.beginPath();
    switch (type) {
      case 'star': {
        const spikes = 5;
        const inner = r * 0.44;
        for (let i = 0; i < spikes * 2; i++) {
          const rad = i % 2 === 0 ? r : inner;
          const angle = (i * Math.PI) / spikes - Math.PI / 2;
          const px = Math.cos(angle) * rad;
          const py = Math.sin(angle) * rad;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        break;
      }

      case 'bolt': {
        ctx.moveTo(r * 0.12, -r);
        ctx.lineTo(-r * 0.56, r * 0.08);
        ctx.lineTo(-r * 0.04, r * 0.08);
        ctx.lineTo(-r * 0.22, r);
        ctx.lineTo(r * 0.58, -r * 0.14);
        ctx.lineTo(r * 0.04, -r * 0.14);
        ctx.closePath();
        break;
      }

      case 'crown': {
        ctx.moveTo(-r * 0.85, r * 0.55);
        ctx.lineTo(-r * 0.95, -r * 0.38);
        ctx.lineTo(-r * 0.42, r * 0.02);
        ctx.lineTo(0, -r * 0.72);
        ctx.lineTo(r * 0.42, r * 0.02);
        ctx.lineTo(r * 0.95, -r * 0.38);
        ctx.lineTo(r * 0.85, r * 0.55);
        ctx.closePath();
        break;
      }

      case 'heart': {
        ctx.moveTo(0, r * 0.82);
        ctx.bezierCurveTo(-r * 1.18, r * 0.12, -r * 0.98, -r * 0.95, 0, -r * 0.28);
        ctx.bezierCurveTo(r * 0.98, -r * 0.95, r * 1.18, r * 0.12, 0, r * 0.82);
        ctx.closePath();
        break;
      }

      case 'arrow': {
        ctx.moveTo(r * 0.95, 0);
        ctx.lineTo(r * 0.05, -r * 0.72);
        ctx.lineTo(r * 0.05, -r * 0.28);
        ctx.lineTo(-r * 0.95, -r * 0.28);
        ctx.lineTo(-r * 0.95, r * 0.28);
        ctx.lineTo(r * 0.05, r * 0.28);
        ctx.lineTo(r * 0.05, r * 0.72);
        ctx.closePath();
        break;
      }

      case 'splatter': {
        const lobes = 11;
        const innerR = r * 0.38;
        const lastMidA = ((lobes - 0.5) / lobes) * Math.PI * 2;
        ctx.moveTo(Math.cos(lastMidA) * innerR, Math.sin(lastMidA) * innerR);
        for (let i = 0; i < lobes; i++) {
          const a = (i / lobes) * Math.PI * 2;
          const midA = ((i + 0.5) / lobes) * Math.PI * 2;
          const outerR = r * (0.62 + ((i * 37) % 10) * 0.048);
          ctx.quadraticCurveTo(
            Math.cos(a) * outerR,
            Math.sin(a) * outerR,
            Math.cos(midA) * innerR,
            Math.sin(midA) * innerR
          );
        }
        ctx.closePath();
        break;
      }
    }
  }
}
