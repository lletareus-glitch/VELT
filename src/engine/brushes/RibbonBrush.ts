import { BrushSettings, StrokeSample, hexToRgb, rgba } from '../types';

interface RibbonVertex {
  x: number;
  y: number;
  nx: number;
  ny: number;
  halfWidth: number;
  alpha: number;
}

/**
 * Smooth variable-width ribbon brush with soft feathered edges and speed dynamics.
 * Fast sweeps taper into sleek aerodynamic ribbons; slow curves expand into lush strokes.
 */
export class RibbonBrush {
  private prev: RibbonVertex | null = null;
  private smoothSpeed = 0;
  private smoothAngle: number | null = null;

  public beginStroke(sample: StrokeSample, settings: BrushSettings, ctx: CanvasRenderingContext2D): void {
    this.prev = null;
    this.smoothSpeed = 0;
    this.smoothAngle = null;

    // Initial soft round cap so short taps also register cleanly
    const rgb = hexToRgb(settings.color);
    const halfW = Math.max(2, settings.size * 0.42 * sample.intensity);
    const alpha = Math.min(0.95, 0.45 + settings.density * 0.5);

    ctx.save();
    const grad = ctx.createRadialGradient(sample.x, sample.y, 0, sample.x, sample.y, halfW * 1.45);
    grad.addColorStop(0, rgba(rgb, alpha * 0.85));
    grad.addColorStop(0.6, rgba(rgb, alpha * 0.45));
    grad.addColorStop(1, rgba(rgb, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(sample.x, sample.y, halfW * 1.45, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    this.prev = {
      x: sample.x,
      y: sample.y,
      nx: 0,
      ny: -1,
      halfWidth: halfW,
      alpha,
    };
  }

  public strokeMove(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings
  ): void {
    if (!this.prev) {
      this.beginStroke(sample, settings, ctx);
      return;
    }

    const dx = sample.x - this.prev.x;
    const dy = sample.y - this.prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1.5) return;

    // Smooth velocity and heading angle; clamp abrupt reversals to avoid bowtie self-intersections
    this.smoothSpeed += (sample.speed - this.smoothSpeed) * 0.25;
    const rawAngle = Math.atan2(dy, dx);
    if (this.smoothAngle === null) {
      this.smoothAngle = rawAngle;
    } else {
      let deltaAngle = rawAngle - this.smoothAngle;
      while (deltaAngle > Math.PI) deltaAngle -= Math.PI * 2;
      while (deltaAngle < -Math.PI) deltaAngle += Math.PI * 2;
      const maxTurn = Math.min(0.45, Math.max(0.08, dist / Math.max(8, this.prev.halfWidth * 1.4)));
      const stepAngle = Math.max(-maxTurn, Math.min(maxTurn, deltaAngle * 0.35));
      this.smoothAngle += stepAngle;
    }

    // Perpendicular unit normal
    const nx = -Math.sin(this.smoothAngle);
    const ny = Math.cos(this.smoothAngle);

    // Ensure previous vertex uses matching normal on the very first moving segment
    if (this.prev.nx === 0 && this.prev.ny === -1) {
      this.prev.nx = nx;
      this.prev.ny = ny;
    }

    // Speed-driven ribbon width: slower = wider, faster = sleeker taper
    const speedFactor = Math.min(1, this.smoothSpeed / 1350);
    const dynamicScale = 1.05 - speedFactor * 0.68;
    const targetHalfW = Math.max(1.8, settings.size * 0.56 * dynamicScale * (0.45 + sample.intensity * 0.55));
    const halfWidth = this.prev.halfWidth + (targetHalfW - this.prev.halfWidth) * 0.32;
    const alpha = Math.min(0.95, (0.35 + settings.density * 0.6) * (0.7 + sample.intensity * 0.3));

    const curr: RibbonVertex = {
      x: sample.x,
      y: sample.y,
      nx,
      ny,
      halfWidth,
      alpha,
    };

    const rgb = hexToRgb(settings.color);
    ctx.save();

    // Layer 1: Wide soft atmospheric feather edge
    this.drawQuad(ctx, this.prev, curr, 1.55, rgba(rgb, alpha * 0.14));
    // Layer 2: Mid soft body blend
    this.drawQuad(ctx, this.prev, curr, 1.18, rgba(rgb, alpha * 0.34));
    // Layer 3: Crisp saturated ribbon core
    this.drawQuad(ctx, this.prev, curr, 0.84, rgba(rgb, alpha * 0.82));
    // Layer 4: Subtle luminous center filament
    this.drawQuad(ctx, this.prev, curr, 0.26, `rgba(255, 255, 255, ${(alpha * 0.24).toFixed(3)})`);

    ctx.restore();
    this.prev = curr;
  }

  public endStroke(): void {
    this.prev = null;
    this.smoothAngle = null;
  }

  private drawQuad(
    ctx: CanvasRenderingContext2D,
    a: RibbonVertex,
    b: RibbonVertex,
    widthScale: number,
    fillStyle: string
  ): void {
    const aw = a.halfWidth * widthScale;
    const bw = b.halfWidth * widthScale;

    ctx.fillStyle = fillStyle;
    ctx.beginPath();
    ctx.moveTo(a.x + a.nx * aw, a.y + a.ny * aw);
    ctx.lineTo(b.x + b.nx * bw, b.y + b.ny * bw);
    ctx.lineTo(b.x - b.nx * bw, b.y - b.ny * bw);
    ctx.lineTo(a.x - a.nx * aw, a.y - a.ny * aw);
    ctx.closePath();
    ctx.fill();
  }
}
