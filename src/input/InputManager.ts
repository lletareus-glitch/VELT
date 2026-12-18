import { ControllerInputProvider } from './ControllerInputProvider';
import { PointerInputProvider } from './PointerInputProvider';
import {
  ConnectionStatus,
  ImuConfig,
  InputMode,
  InputSource,
  InputState,
  WheelControlEvent,
} from './types';

export interface InputManagerCallbacks {
  onStateChange: (state: InputState) => void;
  onModeChange?: (mode: InputMode, activeSource: InputSource) => void;
  onActiveSourceChange?: (source: InputSource, reason?: string) => void;
  onWheel?: (event: WheelControlEvent) => void;
  onConnectionStatusChange?: (status: ConnectionStatus, detail?: string) => void;
  onRemoteCalibrate?: () => void;
}

/**
 * Unified Input Manager for Interactive Whiteboards & Optional External Controllers.
 *
 * Routing policies:
 *  - `auto` (default): Pointer (touch/mouse/stylus) works out-of-the-box, while Controller
 *    listens passively on WebSocket. Hot-plugging a controller automatically promotes it
 *    without restarting the app, and losing signal automatically fails back to Pointer.
 *  - `pointer`: Strictly mouse/touch/stylus (manual fallback at any moment).
 *  - `controller`: Prefers controller; if `autoFallback` is enabled, automatically falls back
 *    to pointer on connection loss so the board never freezes during a class.
 */
export class InputManager {
  private pointerProvider: PointerInputProvider;
  private controllerProvider: ControllerInputProvider;
  private callbacks: InputManagerCallbacks;

  private mode: InputMode = 'auto';
  private activeSource: InputSource = 'pointer';
  private autoFallback = true;
  private lastPointerStrokeEndMs = 0;
  private lastReportedStatus: ConnectionStatus = 'fallback';
  private lastReportedDetail = 'Резервный режим · Тач / Мышь';

  private readonly pointerTakeoverCooldownMs = 600;

  constructor(targetElement: HTMLElement, callbacks: InputManagerCallbacks, wsUrl?: string) {
    this.callbacks = callbacks;

    this.pointerProvider = new PointerInputProvider(targetElement, {
      onStateChange: (state) => {
        if (!state.isSpraying && this.activeSource === 'pointer') {
          this.lastPointerStrokeEndMs = performance.now();
        }
        // In auto mode, touching/clicking the board while controller is not actively spraying
        // immediately allows drawing with finger/stylus/mouse!
        if (this.mode === 'auto' && this.activeSource === 'controller' && state.isSpraying) {
          if (!this.controllerProvider.getState().isSpraying) {
            this.setActiveSource('pointer', 'Переход на касание / мышь');
          }
        }
        if (this.activeSource === 'pointer') {
          this.callbacks.onStateChange(state);
        }
      },
      onWheel: (e) => {
        this.callbacks.onWheel?.(e);
      },
    });

    this.controllerProvider = new ControllerInputProvider(
      {
        onStateChange: (state) => {
          if (this.mode === 'pointer') return;
          if (this.activeSource !== 'controller') {
            // Never promote on release/clear frames (e.g. disconnect cleanup)
            if (!state.isHovering && !state.isSpraying) return;
            // In auto mode, block hover-only takeover while user is drawing with pointer or just finished
            const pointerSpraying = this.pointerProvider.getState().isSpraying;
            const inCooldown = performance.now() - this.lastPointerStrokeEndMs < this.pointerTakeoverCooldownMs;
            if (this.mode === 'auto' && !state.isSpraying && (pointerSpraying || inCooldown)) {
              return;
            }
            if (pointerSpraying && state.isSpraying) {
              // Avoid merging two simultaneous strokes mid-drag
              return;
            }
            this.setActiveSource('controller', 'Контроллер подключён');
          }
          if (this.activeSource === 'controller') {
            this.callbacks.onStateChange(state);
          }
        },
        onStatusChange: (status, detail) => {
          this.handleControllerStatus(status, detail);
        },
        onSignalActive: () => {
          if (this.mode === 'pointer') return;
          const pointerSpraying = this.pointerProvider.getState().isSpraying;
          if (this.activeSource !== 'controller' && !pointerSpraying) {
            this.setActiveSource('controller', 'Контроллер активен');
          }
        },
        onSignalLost: (reason) => {
          if (this.mode === 'pointer') return;
          if (this.autoFallback || this.mode === 'auto') {
            this.setActiveSource('pointer', `${reason} — возврат на Тач / Мышь`);
            this.emitStatus('fallback', 'Нет связи · Резервный режим (Тач / Мышь)');
          } else {
            this.emitStatus('disconnected', reason);
          }
        },
        onRemoteCalibrate: () => {
          this.callbacks.onRemoteCalibrate?.();
        },
      },
      wsUrl
    );

    // Start Pointer immediately + passive Controller watcher in auto mode
    this.pointerProvider.start();
    this.controllerProvider.start();
    this.emitStatus('fallback', 'Резервный режим · Тач / Мышь');
  }

  public getMode(): InputMode {
    return this.mode;
  }

  public getActiveSource(): InputSource {
    return this.activeSource;
  }

  public getAutoFallback(): boolean {
    return this.autoFallback;
  }

  public setAutoFallback(enabled: boolean): void {
    this.autoFallback = enabled;
  }

  public getConnectionStatus(): { status: ConnectionStatus; detail: string } {
    return { status: this.lastReportedStatus, detail: this.lastReportedDetail };
  }

  public setMode(nextMode: InputMode): void {
    if (this.mode === nextMode) return;

    if (nextMode === 'pointer') {
      // Switch activeSource cleanly (emitting release frame) BEFORE blocking controller events
      this.setActiveSource('pointer', 'Выбран режим Тач / Мышь');
      this.mode = nextMode;
      this.controllerProvider.stop();
      this.pointerProvider.start();
      this.emitStatus('disabled', 'Только Тач / Мышь');
    } else if (nextMode === 'auto') {
      this.mode = nextMode;
      this.pointerProvider.start();
      this.controllerProvider.start();
      if (this.controllerProvider.hasLiveStream() && !this.pointerProvider.getState().isSpraying) {
        this.setActiveSource('controller', 'Авто: контроллер активен');
        this.emitStatus(this.controllerProvider.getStatus(), this.controllerProvider.getUrl());
      } else {
        this.setActiveSource('pointer');
        this.emitStatus('fallback', 'Авто · Резервный режим (Тач / Мышь)');
      }
    } else {
      // 'controller' mode
      this.mode = nextMode;
      this.pointerProvider.start(); // Keep pointer ready for seamless fallback
      this.controllerProvider.start();
      if (this.controllerProvider.hasLiveStream()) {
        this.setActiveSource('controller', 'Режим контроллера');
      } else if (this.autoFallback) {
        this.setActiveSource('pointer');
        this.emitStatus('fallback', 'Ожидание контроллера · Резерв: Тач / Мышь');
      } else {
        this.setActiveSource('controller');
        this.emitStatus(this.controllerProvider.getStatus(), this.controllerProvider.getUrl());
      }
    }

    this.callbacks.onModeChange?.(this.mode, this.activeSource);
  }

  /**
   * Explicit manual fallback back to Mouse / Touch at any moment.
   */
  public fallbackToPointer(): void {
    if (this.controllerProvider.isSimulating()) {
      this.controllerProvider.setDemoSimulation(false);
    }
    this.setMode('pointer');
  }

  public setViewportSize(width: number, height: number): void {
    this.pointerProvider.setViewportSize(width, height);
    this.controllerProvider.setViewportSize(width, height);
  }

  public getState(): InputState {
    return this.activeSource === 'controller'
      ? this.controllerProvider.getState()
      : this.pointerProvider.getState();
  }

  public getControllerProvider(): ControllerInputProvider {
    return this.controllerProvider;
  }

  public getImuConfig(): ImuConfig {
    return this.controllerProvider.getImuConfig();
  }

  public updateImuConfig(patch: Partial<ImuConfig>): void {
    this.controllerProvider.updateImuConfig(patch);
  }

  public calibrateCenter(): boolean {
    // Only emits a live cursor update if a controller is actively connected & streaming;
    // otherwise resets internal IMU zero offsets silently without hijacking pointer mode.
    return this.controllerProvider.calibrateCenter();
  }

  public destroy(): void {
    this.pointerProvider.stop();
    this.controllerProvider.stop();
  }

  private handleControllerStatus(status: ConnectionStatus, detail?: string): void {
    if (this.mode === 'pointer') {
      this.emitStatus('disabled', 'Только Тач / Мышь');
      return;
    }

    if (status === 'connected' || status === 'simulating') {
      this.emitStatus(status, detail || this.controllerProvider.getUrl());
      return;
    }

    // When controller is unavailable in auto/fallback mode, communicate fallback clearly
    if (this.activeSource === 'pointer' && (this.mode === 'auto' || this.autoFallback)) {
      this.emitStatus('fallback', 'Нет связи · Резервный режим (Тач / Мышь)');
    } else {
      this.emitStatus(status, detail || 'Нет связи');
    }
  }

  private setActiveSource(source: InputSource, reason?: string): void {
    if (this.activeSource === source) return;
    // Release any active stroke/hover on the outgoing source so SprayEngine never gets stuck
    // or connects two distinct input sources with a straight line.
    const outgoing =
      this.activeSource === 'controller'
        ? this.controllerProvider.getState()
        : this.pointerProvider.getState();
    if (outgoing.isSpraying || outgoing.isHovering) {
      this.callbacks.onStateChange({
        ...outgoing,
        isSpraying: false,
        isHovering: false,
        isClamped: false,
        clampEdges: { left: false, right: false, top: false, bottom: false, overshootX: 0, overshootY: 0 },
        timestamp: performance.now(),
      });
    }
    this.activeSource = source;
    this.callbacks.onActiveSourceChange?.(source, reason);
  }

  private emitStatus(status: ConnectionStatus, detail: string): void {
    this.lastReportedStatus = status;
    this.lastReportedDetail = detail;
    this.callbacks.onConnectionStatusChange?.(status, detail);
  }
}
