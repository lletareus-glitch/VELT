import { ImuProcessor } from './ImuProcessor';
import {
  ConnectionStatus,
  ExternalPacket,
  ImuConfig,
  InputProvider,
  InputProviderEvents,
  InputState,
  createEmptyClampEdges,
} from './types';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function parseBool(v: boolean | number | undefined): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v > 0;
  return undefined;
}

/**
 * Optional External Controller Provider (ESP32 / Arduino + IMU + Trigger via WebSocket / Serial bridge).
 * - Connects silently to `ws://localhost:8765` (with automatic reconnect)
 * - Supports normalized/pixel coordinates, Euler yaw/pitch/roll, delta dx/dy, and quaternions
 * - Monitors connection & heartbeat timeouts to trigger clean fallback to PointerInputProvider
 * - Includes built-in virtual IMU demo stream for testing without hardware
 */
export class ControllerInputProvider implements InputProvider {
  public readonly source = 'controller' as const;

  private events: InputProviderEvents;
  private imuProcessor: ImuProcessor;
  private wsUrl: string;
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private demoTimer: number | null = null;
  private demoPhase = 0;

  private active = false;
  private simulating = false;
  private hasReceivedData = false;
  private lastPacketTime = 0;
  private status: ConnectionStatus = 'disabled';
  private viewportWidth = 1920;
  private viewportHeight = 1080;

  private readonly packetTimeoutMs = 4000;

  private state: InputState = {
    x: 960,
    y: 540,
    normX: 0.5,
    normY: 0.5,
    isSpraying: false,
    intensity: 0.85,
    isHovering: false,
    isClamped: false,
    clampEdges: createEmptyClampEdges(),
    source: 'controller',
    timestamp: performance.now(),
  };

  constructor(events: InputProviderEvents, defaultUrl = 'ws://localhost:8765') {
    this.events = events;
    this.wsUrl = defaultUrl;
    this.imuProcessor = new ImuProcessor();
  }

  public start(): void {
    if (this.active) return;
    this.active = true;
    this.hasReceivedData = false;

    if (this.simulating) {
      this.startDemoLoop();
    } else {
      this.connect();
    }
    this.startHeartbeatMonitor();
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    this.hasReceivedData = false;
    this.clearReconnect();
    this.stopHeartbeatMonitor();
    this.stopDemoLoop();
    this.disconnectSocket();
    this.setStatus('disabled', 'Отключён');

    if (this.state.isSpraying || this.state.isHovering) {
      this.state = {
        ...this.state,
        isSpraying: false,
        isHovering: false,
        isClamped: false,
        clampEdges: createEmptyClampEdges(),
        timestamp: performance.now(),
      };
      this.events.onStateChange(this.getState());
    }
  }

  public isConnectedOrSimulating(): boolean {
    return this.status === 'connected' || this.status === 'simulating';
  }

  public hasLiveStream(): boolean {
    return this.active && this.isConnectedOrSimulating() && (this.simulating || this.hasReceivedData);
  }

  public setViewportSize(width: number, height: number): void {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
    this.state.x = this.state.normX * this.viewportWidth;
    this.state.y = this.state.normY * this.viewportHeight;
  }

  public getState(): InputState {
    return {
      ...this.state,
      clampEdges: { ...this.state.clampEdges },
      telemetry: this.state.telemetry ? { ...this.state.telemetry } : undefined,
    };
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public getUrl(): string {
    return this.wsUrl;
  }

  public setUrl(url: string): void {
    const trimmed = url.trim();
    if (!trimmed) return;
    this.wsUrl = trimmed;
    if (this.active && !this.simulating) {
      this.reconnectNow();
    }
  }

  public reconnectNow(): void {
    if (!this.active) return;
    this.simulating = false;
    this.hasReceivedData = false;
    this.stopDemoLoop();
    this.clearReconnect();
    this.disconnectSocket();
    this.releaseSprayAndNotify();
    this.connect();
  }

  public getImuConfig(): ImuConfig {
    return this.imuProcessor.getConfig();
  }

  public updateImuConfig(patch: Partial<ImuConfig>): void {
    this.imuProcessor.updateConfig(patch);
  }

  public calibrateCenter(): boolean {
    const centered = this.imuProcessor.calibrateCenter();
    const isLive = this.hasLiveStream();
    this.state = {
      ...this.state,
      normX: centered.normX,
      normY: centered.normY,
      x: centered.normX * this.viewportWidth,
      y: centered.normY * this.viewportHeight,
      // Always end active stroke when re-centering so we don't draw a streak to (0.5, 0.5)
      isSpraying: false,
      isClamped: false,
      clampEdges: createEmptyClampEdges(),
      isHovering: isLive,
      telemetry: centered.telemetry,
      timestamp: performance.now(),
    };
    if (isLive) {
      this.events.onStateChange(this.getState());
    }
    return isLive;
  }

  public setDemoSimulation(enabled: boolean): void {
    if (this.simulating === enabled) return;
    this.simulating = enabled;
    if (!this.active) return;

    if (enabled) {
      this.clearReconnect();
      this.disconnectSocket();
      this.startDemoLoop();
    } else {
      this.stopDemoLoop();
      this.hasReceivedData = false;
      this.releaseSprayAndNotify();
      this.events.onSignalLost?.('Demo IMU остановлен');
      this.connect();
    }
  }

  public isSimulating(): boolean {
    return this.simulating;
  }

  public ingestPacket(packet: ExternalPacket): void {
    if (!this.active) return;

    const now = performance.now();
    const processed = this.imuProcessor.processPacket(
      packet,
      this.viewportWidth,
      this.viewportHeight,
      now
    );

    const sprayVal =
      parseBool(packet.spray) ?? parseBool(packet.active) ?? parseBool(packet.button);

    const rawIntensity =
      typeof packet.intensity === 'number' && Number.isFinite(packet.intensity)
        ? packet.intensity
        : typeof packet.pressure === 'number' && Number.isFinite(packet.pressure)
          ? packet.pressure
          : undefined;

    const hasMeaningfulField =
      processed !== null ||
      sprayVal !== undefined ||
      rawIntensity !== undefined ||
      packet.calibrate === true;

    if (!hasMeaningfulField) {
      return;
    }

    this.lastPacketTime = now;
    if (!this.hasReceivedData) {
      this.hasReceivedData = true;
      this.events.onSignalActive?.();
    }

    if (packet.calibrate === true) {
      this.calibrateCenter();
      this.events.onRemoteCalibrate?.();
      return;
    }

    const nextIntensity =
      rawIntensity !== undefined ? clamp(rawIntensity, 0.05, 1) : this.state.intensity;

    if (processed) {
      this.state = {
        ...this.state,
        normX: processed.normX,
        normY: processed.normY,
        x: processed.normX * this.viewportWidth,
        y: processed.normY * this.viewportHeight,
        isSpraying: sprayVal ?? this.state.isSpraying,
        intensity: nextIntensity,
        isHovering: true,
        isClamped: processed.isClamped,
        clampEdges: processed.clampEdges,
        telemetry: processed.telemetry,
        timestamp: this.lastPacketTime,
      };
      this.events.onStateChange(this.getState());
    } else if (sprayVal !== undefined || rawIntensity !== undefined) {
      this.state = {
        ...this.state,
        isSpraying: sprayVal ?? this.state.isSpraying,
        intensity: nextIntensity,
        timestamp: this.lastPacketTime,
      };
      this.events.onStateChange(this.getState());
    }
  }

  private connect(): void {
    if (!this.active || this.simulating) return;
    this.clearReconnect();
    this.setStatus('connecting', this.wsUrl);

    try {
      const socket = new WebSocket(this.wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket || !this.active) return;
        this.lastPacketTime = performance.now();
        this.setStatus('connected', this.wsUrl);
        // Defer `onSignalActive()` until actual telemetry/trigger packet arrives
        // so an idle ws-hub without an ESP32 streaming never hijacks the whiteboard.
      };

      socket.onmessage = (event: MessageEvent) => {
        if (this.ws !== socket || !this.active) return;
        if (typeof event.data !== 'string') return;
        this.parseAndIngest(event.data);
      };

      socket.onerror = () => {
        if (this.ws !== socket || !this.active) return;
        // Let onclose handle scheduling reconnect cleanly
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        this.ws = null;
        if (!this.active || this.simulating) return;

        const wasStreaming = this.status === 'connected' || this.hasReceivedData;
        this.hasReceivedData = false;
        this.releaseSprayAndNotify();

        this.setStatus('disconnected', `Нет связи (${this.wsUrl})`);
        if (wasStreaming) {
          this.events.onSignalLost?.('Соединение с контроллером прервано');
        }
        this.scheduleReconnect();
      };
    } catch {
      this.setStatus('error', `Некорректный URL: ${this.wsUrl}`);
      this.scheduleReconnect();
    }
  }

  private releaseSprayAndNotify(): void {
    if (this.state.isSpraying || this.state.isHovering) {
      this.state = {
        ...this.state,
        isSpraying: false,
        isHovering: false,
        isClamped: false,
        clampEdges: createEmptyClampEdges(),
        timestamp: performance.now(),
      };
      this.events.onStateChange(this.getState());
    }
  }

  private startHeartbeatMonitor(): void {
    this.stopHeartbeatMonitor();
    this.heartbeatTimer = window.setInterval(() => {
      if (!this.active || this.simulating) return;
      if (this.status === 'connected' && this.hasReceivedData) {
        const silentFor = performance.now() - this.lastPacketTime;
        if (silentFor > this.packetTimeoutMs) {
          this.hasReceivedData = false;
          this.releaseSprayAndNotify();
          this.events.onSignalLost?.('Таймаут сигнала от контроллера');
        }
      }
    }, 1000);
  }

  private stopHeartbeatMonitor(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private parseAndIngest(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const data = JSON.parse(trimmed) as unknown;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        this.ingestPacket(data as ExternalPacket);
      }
    } catch {
      // Ignore non-JSON frames
    }
  }

  private disconnectSocket(): void {
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore close error
      }
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    this.reconnectTimer = window.setTimeout(() => {
      if (this.active && !this.simulating) {
        this.connect();
      }
    }, 3000);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startDemoLoop(): void {
    this.stopDemoLoop();
    this.hasReceivedData = true;
    this.setStatus('simulating', 'Demo IMU (виртуальный ESP32)');
    this.demoPhase = 0;
    this.events.onSignalActive?.();

    this.demoTimer = window.setInterval(() => {
      if (!this.active || !this.simulating) return;
      this.demoPhase += 0.032;
      const t = this.demoPhase;

      const jitterX = (Math.random() - 0.5) * 0.45;
      const jitterY = (Math.random() - 0.5) * 0.45;
      const yaw = Math.sin(t) * 34 + jitterX;
      const pitch = Math.sin(t * 2) * 20 + jitterY;
      const spray = Math.sin(t * 0.65) > -0.35;
      const intensity = 0.55 + 0.4 * (0.5 + 0.5 * Math.cos(t * 1.3));

      this.ingestPacket({
        yaw,
        pitch,
        roll: Math.cos(t) * 8,
        spray,
        intensity,
      });
    }, 16);
  }

  private stopDemoLoop(): void {
    if (this.demoTimer !== null) {
      window.clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
  }

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.events.onStatusChange?.(status, detail);
  }
}
