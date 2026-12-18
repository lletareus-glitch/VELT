import { BrushSettings, StrokeSample, hexToRgb, rgba } from '../types';

/**
 * Soft diffused airbrush / watercolor mist brush tailored for bright gallery walls.
 * Layers translucent pigmented gradients and airy floating mist particles with smooth blending.
 */
export class DiffuseBrush {
  private cachedColor = '';
  private glowSprite: HTMLCanvasElement;

  constructor() {
    this.glowSprite = document.createElement('canvas');
    this.glowSprite.width = 128;
    this.glowSprite.height = 128;
  }

  public paintPoint(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings,
    isInterpolatedStep: boolean
  ): void {
    this.ensureGlowSprite(settings.color);

    const rgb = hexToRgb(settings.color);
    const flow = settings.density * sample.intensity;
    const speedNorm = Math.min(1, sample.speed / 1200);
    const radius = settings.size * (1.28 + speedNorm * 0.32);
    const isVeryLight = (rgb.r * 0.299 + rgb.g * 0.587 + rgb.b * 0.114) > 235;

    ctx.save();

    // 1. Soft translucent airbrush bloom (multiply gives lush watercolor/ink mixing on white)
    ctx.globalCompositeOperation = isVeryLight ? 'source-over' : 'multiply';
    const baseAlpha = (isInterpolatedStep ? 0.045 : 0.095) * flow * (1.12 - speedNorm * 0.45);
    ctx.globalAlpha = Math.min(0.28, baseAlpha);
    ctx.drawImage(this.glowSprite, sample.x - radius, sample.y - radius, radius * 2, radius * 2);

    // 2. Soft scattered diffused mist puffs around the path
    const orbCount = isInterpolatedStep ? 2 : 5;
    for (let i = 0; i < orbCount; i++) {
      const angle = Math.random() * Math.PI * 2;
      const dist = Math.pow(Math.random(), 0.78) * radius * 0.92;
      const ox = sample.x + Math.cos(angle) * dist;
      const oy = sample.y + Math.sin(angle) * dist;
      const orbR = radius * (0.16 + Math.random() * 0.28);

      ctx.globalAlpha = Math.min(0.22, (0.04 + Math.random() * 0.085) * flow);
      ctx.drawImage(this.glowSprite, ox - orbR, oy - orbR, orbR * 2, orbR * 2);
    }

    // 3. Normal-blend pigmented core so colors retain true vibrancy when layered over dark paint too
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = Math.min(0.24, baseAlpha * 0.85);
    const innerR = radius * 0.62;
    ctx.drawImage(this.glowSprite, sample.x - innerR, sample.y - innerR, innerR * 2, innerR * 2);

    // 4. Delicate fine pigment grain inside the diffuse cloud
    if (!isInterpolatedStep && Math.random() < 0.55 * flow) {
      const angle = Math.random() * Math.PI * 2;
      const dist = Math.random() * radius * 0.65;
      ctx.globalAlpha = 0.42 * flow;
      ctx.fillStyle = rgba(rgb, 0.85);
      ctx.beginPath();
      ctx.arc(sample.x + Math.cos(angle) * dist, sample.y + Math.sin(angle) * dist, 1.35, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  private ensureGlowSprite(color: string): void {
    if (this.cachedColor === color) return;
    this.cachedColor = color;

    const rgb = hexToRgb(color);
    const ctx = this.glowSprite.getContext('2d');
    if (!ctx) return;

    const size = this.glowSprite.width;
    const half = size / 2;
    ctx.clearRect(0, 0, size, size);

    const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
    grad.addColorStop(0, rgba(rgb, 0.92));
    grad.addColorStop(0.26, rgba(rgb, 0.56));
    grad.addColorStop(0.58, rgba(rgb, 0.18));
    grad.addColorStop(1, rgba(rgb, 0));

    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
}
