import { BrushSettings, DEFAULT_TEXT_PHRASE, StrokeSample, hexToRgb, rgba } from '../types';

function splitGraphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/**
 * Renders a custom phrase character-by-character along a drawn curve
 * using exact arc-length stepping and smoothed curve tangent rotation.
 */
export class TextBrush {
  private lastX = 0;
  private lastY = 0;
  private active = false;
  private distanceAccum = 0;
  private charIndex = 0;
  private smoothAngle: number | null = null;
  private prevGlyphHalfWidth = 0;
  private cachedPhrase = '';
  private cachedGlyphs: string[] = [];

  public beginStroke(sample: StrokeSample): void {
    this.lastX = sample.x;
    this.lastY = sample.y;
    this.active = true;
    this.distanceAccum = 0;
    this.charIndex = 0;
    this.smoothAngle = null;
    this.prevGlyphHalfWidth = 0;
  }

  public strokeMove(
    ctx: CanvasRenderingContext2D,
    sample: StrokeSample,
    settings: BrushSettings
  ): boolean {
    if (!this.active) {
      this.beginStroke(sample);
      return false;
    }

    const phrase = (settings.textPhrase || DEFAULT_TEXT_PHRASE).trim() || DEFAULT_TEXT_PHRASE;
    if (phrase !== this.cachedPhrase) {
      this.cachedPhrase = phrase;
      this.cachedGlyphs = splitGraphemes(`${phrase}   `);
    }
    const glyphs = this.cachedGlyphs;

    const segDx = sample.x - this.lastX;
    const segDy = sample.y - this.lastY;
    const segLen = Math.hypot(segDx, segDy);
    if (segLen < 0.75) return false;

    const rawAngle = Math.atan2(segDy, segDx);
    if (this.smoothAngle === null) {
      this.smoothAngle = rawAngle;
    } else {
      let delta = rawAngle - this.smoothAngle;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      this.smoothAngle += delta * 0.3;
    }

    const fontSize = Math.max(14, Math.min(110, Math.round(settings.size * 0.92)));
    const tracking = Math.max(1.5, fontSize * 0.08);
    const rgb = hexToRgb(settings.color);
    const alpha = Math.min(1, 0.55 + settings.density * 0.45) * (0.65 + sample.intensity * 0.35);

    ctx.save();
    ctx.font = `700 ${fontSize}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    let consumed = 0;
    const dirX = segDx / segLen;
    const dirY = segDy / segLen;

    // Walk along the segment placing as many characters as fit by arc length
    let emitted = false;
    let safety = 0;
    while (safety < 32 && glyphs.length > 0) {
      safety++;
      const ch = glyphs[this.charIndex % glyphs.length];
      const measured = Math.max(fontSize * 0.34, ctx.measureText(ch).width);
      const currHalfWidth = measured * 0.5;
      const neededStep =
        this.charIndex === 0
          ? Math.max(4, currHalfWidth * 0.4)
          : this.prevGlyphHalfWidth + currHalfWidth + tracking;

      const remainingInSeg = segLen - consumed;
      if (this.distanceAccum + remainingInSeg < neededStep) {
        this.distanceAccum += remainingInSeg;
        break;
      }

      const advance = Math.max(0, neededStep - this.distanceAccum);
      consumed += advance;
      const px = this.lastX + dirX * consumed;
      const py = this.lastY + dirY * consumed;

      if (ch.trim().length > 0) {
        emitted = true;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(this.smoothAngle);

        // Soft spray neon aura behind letter
        ctx.shadowColor = rgba(rgb, alpha * 0.72);
        ctx.shadowBlur = Math.max(6, fontSize * 0.32);
        ctx.fillStyle = rgba(rgb, alpha);
        ctx.fillText(ch, 0, 0);

        // Crisp readable top layer
        ctx.shadowBlur = 0;
        ctx.fillStyle = rgba(rgb, Math.min(1, alpha * 1.1));
        ctx.fillText(ch, 0, 0);

        // Fine aerosol mist scatter around glyph
        const dustCount = Math.max(3, Math.round(fontSize * 0.16 * settings.density));
        for (let i = 0; i < dustCount; i++) {
          const rx = (Math.random() - 0.5) * measured * 1.35;
          const ry = (Math.random() - 0.5) * fontSize * 1.15;
          const dSize = 0.8 + Math.random() * 1.2;
          ctx.fillStyle = rgba(rgb, alpha * (0.18 + Math.random() * 0.25));
          ctx.fillRect(rx, ry, dSize, dSize);
        }

        ctx.restore();
      }

      this.prevGlyphHalfWidth = currHalfWidth;
      this.charIndex += 1;
      this.distanceAccum = 0;
    }

    ctx.restore();

    this.lastX = sample.x;
    this.lastY = sample.y;
    return emitted;
  }

  public endStroke(): void {
    this.active = false;
    this.smoothAngle = null;
  }
}
