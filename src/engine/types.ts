export type ToolType = 'spray' | 'ribbon' | 'diffuse' | 'pencil' | 'text' | 'stamp' | 'eraser';

export type StampType = 'star' | 'bolt' | 'crown' | 'heart' | 'arrow' | 'splatter';

export type WallTheme = 'gallery' | 'concrete' | 'pure';

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface BrushSettings {
  tool: ToolType;
  color: string;
  /** Brush radius/scale in CSS pixels (4 .. 120) */
  size: number;
  /** Paint density / opacity / flow (0.1 .. 1.0) */
  density: number;
  /** Custom phrase for TEXT tool */
  textPhrase: string;
  /** Active stencil for STAMP tool */
  stampType: StampType;
}

export interface StrokeSample {
  x: number;
  y: number;
  /** Instantaneous speed in CSS px/sec */
  speed: number;
  /** Pressure / intensity [0..1] */
  intensity: number;
  /** Delta time since last sample in seconds */
  dt: number;
  /** Dwell duration in current neighborhood in seconds */
  dwell: number;
}

export interface EngineCallbacks {
  onHistoryChange?: (canUndo: boolean, canRedo: boolean, undoCount: number) => void;
  onFpsUpdate?: (fps: number) => void;
}

export const DEFAULT_TEXT_PHRASE = 'Your next big idea is already here.';

export const GRAFFITI_PALETTE: { name: string; hex: string }[] = [
  { name: 'Obsidian Ink', hex: '#111318' },
  { name: 'Signal Vermilion', hex: '#FF3B1D' },
  { name: 'Electric Cobalt', hex: '#2546FF' },
  { name: 'Acid Magenta', hex: '#E6007A' },
  { name: 'Cyber Cyan', hex: '#00A8E8' },
  { name: 'Emerald Acid', hex: '#00B86B' },
  { name: 'Chartreuse', hex: '#A4DE02' },
  { name: 'Cadmium Gold', hex: '#FFB400' },
  { name: 'Tangerine Pop', hex: '#FF6B00' },
  { name: 'Ultraviolet', hex: '#7C3AED' },
  { name: 'Concrete Grey', hex: '#64748B' },
  { name: 'Gallery White', hex: '#FFFFFF' },
];

export function hexToRgb(hex: string): RGB {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return { r: r || 0, g: g || 0, b: b || 0 };
  }
  const num = parseInt(clean, 16);
  if (Number.isNaN(num)) return { r: 255, g: 255, b: 255 };
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

export function rgba(rgb: RGB, alpha: number): string {
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Math.min(1, Math.max(0, alpha)).toFixed(3)})`;
}
