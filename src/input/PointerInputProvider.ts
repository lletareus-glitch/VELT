import {
  InputProvider,
  InputProviderEvents,
  InputState,
  createEmptyClampEdges,
} from './types';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/**
 * Primary Input Provider for PCs, Touch Panels & Interactive Whiteboards.
 * Handles Mouse, Finger Touch, and Stylus via Pointer Events:
 * - Prevents accidental browser scroll, pinch-zoom, drag, and context menu
 * - Captures single active pointer cleanly (ignores palm / secondary accidental touches)
 * - Uses getCoalescedEvents() for high-frequency smooth touch & stylus interpolation
 * - Supports stylus pressure and mouse wheel brush sizing
 */
export class PointerInputProvider implements InputProvider {
  public readonly source = 'pointer' as const;

  private target: HTMLElement;
  private events: InputProviderEvents;
  private active = false;
  private activePointerId: number | null = null;
  private viewportWidth = 1;
  private viewportHeight = 1;

  private state: InputState = {
    x: 0,
    y: 0,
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

  constructor(target: HTMLElement, events: InputProviderEvents) {
    this.target = target;
    this.events = events;
    this.viewportWidth = Math.max(1, target.clientWidth);
    this.viewportHeight = Math.max(1, target.clientHeight);
  }

  public start(): void {
    if (this.active) return;
    this.active = true;

    this.target.addEventListener('pointerdown', this.handlePointerDown);
    window.addEventListener('pointermove', this.handlePointerMove);
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handlePointerUp);
    window.addEventListener('blur', this.handleWindowBlur);
    this.target.addEventListener('lostpointercapture', this.handleLostCapture);
    this.target.addEventListener('pointerleave', this.handlePointerLeave);
    this.target.addEventListener('wheel', this.handleWheel, { passive: false });
    this.target.addEventListener('contextmenu', this.handlePreventDefault);
    this.target.addEventListener('touchstart', this.handlePreventDefault, { passive: false });
    this.target.addEventListener('touchmove', this.handlePreventDefault, { passive: false });
    this.target.addEventListener('dragstart', this.handlePreventDefault);
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    this.activePointerId = null;

    this.target.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handlePointerUp);
    window.removeEventListener('blur', this.handleWindowBlur);
    this.target.removeEventListener('lostpointercapture', this.handleLostCapture);
    this.target.removeEventListener('pointerleave', this.handlePointerLeave);
    this.target.removeEventListener('wheel', this.handleWheel);
    this.target.removeEventListener('contextmenu', this.handlePreventDefault);
    this.target.removeEventListener('touchstart', this.handlePreventDefault);
    this.target.removeEventListener('touchmove', this.handlePreventDefault);
    this.target.removeEventListener('dragstart', this.handlePreventDefault);

    if (this.state.isSpraying || this.state.isHovering) {
      this.state = {
        ...this.state,
        isSpraying: false,
        isHovering: false,
        timestamp: performance.now(),
      };
      this.events.onStateChange(this.getState());
    }
  }

  public setViewportSize(width: number, height: number): void {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
  }

  public getState(): InputState {
    return {
      ...this.state,
      clampEdges: { ...this.state.clampEdges },
    };
  }

  private extractCoords(e: PointerEvent): { x: number; y: number; normX: number; normY: number } {
    const rect = this.target.getBoundingClientRect();
    const width = Math.max(1, rect.width || this.viewportWidth);
    const height = Math.max(1, rect.height || this.viewportHeight);
    const x = clamp(e.clientX - rect.left, 0, width);
    const y = clamp(e.clientY - rect.top, 0, height);
    return {
      x,
      y,
      normX: x / width,
      normY: y / height,
    };
  }

  private extractIntensity(e: PointerEvent): number {
    if (e.pointerType === 'pen' && e.pressure > 0) {
      return clamp(e.pressure, 0.15, 1);
    }
    return 1;
  }

  private handlePointerDown = (e: PointerEvent): void => {
    if (!this.active) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    // Ignore secondary touches while primary finger/stylus stroke is active
    if (this.activePointerId !== null) return;

    e.preventDefault();
    // Release focus from sliders/text inputs so keyboard shortcuts work immediately while drawing
    if (document.activeElement instanceof HTMLElement && !this.target.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    this.activePointerId = e.pointerId;
    try {
      this.target.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors on synthetic events
    }

    const coords = this.extractCoords(e);
    this.state = {
      ...this.state,
      ...coords,
      isSpraying: true,
      isHovering: true,
      intensity: this.extractIntensity(e),
      timestamp: performance.now(),
    };
    this.events.onStateChange(this.getState());
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (!this.active) return;

    if (this.activePointerId !== null && e.pointerId !== this.activePointerId) {
      return;
    }

    // Hide canvas reticle cleanly when hovering over HUD controls while not drawing
    if (this.activePointerId === null && e.target instanceof Node && !this.target.contains(e.target)) {
      if (this.state.isHovering) {
        this.state = {
          ...this.state,
          isHovering: false,
          isSpraying: false,
          timestamp: performance.now(),
        };
        this.events.onStateChange(this.getState());
      }
      return;
    }

    // Ignore non-drawing touch moves without active capture
    if (this.activePointerId === null && e.pointerType === 'touch') {
      return;
    }

    const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const list = samples.length > 0 ? samples : [e];

    for (const sample of list) {
      const coords = this.extractCoords(sample);
      const mouseReleased =
        this.activePointerId !== null && sample.pointerType === 'mouse' && (sample.buttons & 1) === 0;
      if (mouseReleased) {
        this.activePointerId = null;
      }
      const spraying = this.activePointerId !== null && !mouseReleased;

      this.state = {
        ...this.state,
        ...coords,
        isSpraying: spraying,
        isHovering: true,
        intensity: this.extractIntensity(sample),
        timestamp: performance.now(),
      };
      this.events.onStateChange(this.getState());
    }
  };

  private handlePointerUp = (e: PointerEvent): void => {
    if (!this.active) return;
    if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;

    this.activePointerId = null;
    try {
      if (this.target.hasPointerCapture(e.pointerId)) {
        this.target.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }

    const coords = this.extractCoords(e);
    this.state = {
      ...this.state,
      ...coords,
      isSpraying: false,
      isHovering: e.pointerType === 'mouse',
      intensity: 1,
      timestamp: performance.now(),
    };
    this.events.onStateChange(this.getState());
  };

  private handlePointerLeave = (e: PointerEvent): void => {
    if (!this.active || this.activePointerId !== null) return;
    if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;

    this.state = {
      ...this.state,
      isHovering: false,
      isSpraying: false,
      timestamp: performance.now(),
    };
    this.events.onStateChange(this.getState());
  };

  private handleWindowBlur = (): void => {
    if (!this.active) return;
    this.activePointerId = null;
    if (this.state.isSpraying || this.state.isHovering) {
      this.state = {
        ...this.state,
        isSpraying: false,
        isHovering: false,
        intensity: 1,
        timestamp: performance.now(),
      };
      this.events.onStateChange(this.getState());
    }
  };

  private handleLostCapture = (e: PointerEvent): void => {
    if (this.activePointerId !== null && e.pointerId === this.activePointerId) {
      this.handleWindowBlur();
    }
  };

  private handleWheel = (e: WheelEvent): void => {
    if (!this.active) return;
    e.preventDefault();
    this.events.onWheel?.({
      deltaY: e.deltaY,
      shiftKey: e.shiftKey,
    });
  };

  private handlePreventDefault = (e: Event): void => {
    e.preventDefault();
  };
}
