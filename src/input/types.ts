/** Actual physical source currently producing coordinates */
export type InputSource = 'pointer' | 'controller';

/** User/Teacher configured routing policy */
export type InputMode = 'auto' | 'pointer' | 'controller';

export type ConnectionStatus =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'fallback'
  | 'error'
  | 'simulating';

export interface ClampEdges {
  left: boolean;
  right: boolean;
  top: boolean;
  bottom: boolean;
  overshootX: number;
  overshootY: number;
}

export interface RawTelemetry {
  packetType: 'coords' | 'euler' | 'delta' | 'quaternion' | 'none';
  yaw?: number;
  pitch?: number;
  roll?: number;
  dx?: number;
  dy?: number;
  rawNormX?: number;
  rawNormY?: number;
  hz: number;
}

export interface InputState {
  /** Canvas coordinate in CSS pixels */
  x: number;
  /** Canvas coordinate in CSS pixels */
  y: number;
  /** Normalized coordinate [0..1] after clamping */
  normX: number;
  /** Normalized coordinate [0..1] after clamping */
  normY: number;
  /** Whether the spray/trigger is currently pressed */
  isSpraying: boolean;
  /** Spray pressure/intensity [0..1] */
  intensity: number;
  /** Whether pointer/controller has active coordinates on canvas */
  isHovering: boolean;
  /** True when controller/IMU coordinates exceeded canvas bounds and were clamped */
  isClamped: boolean;
  /** Which edges are currently clamped */
  clampEdges: ClampEdges;
  /** Active physical source ('pointer' = mouse/touch/stylus, 'controller' = WebSocket/IMU) */
  source: InputSource;
  /** Monotonic timestamp (ms) */
  timestamp: number;
  /** Optional telemetry for controller HUD display */
  telemetry?: RawTelemetry;
}

export interface ImuConfig {
  /** Horizontal sensitivity multiplier (0.2 .. 5.0) */
  sensX: number;
  /** Vertical sensitivity multiplier (0.2 .. 5.0) */
  sensY: number;
  /** Anti-jitter deadzone in normalized screen units (0 .. 0.05) */
  deadzone: number;
  /** EMA low-pass smoothing factor (0 = raw, 0.92 = heavy smoothing) */
  smoothing: number;
  /** Invert horizontal axis */
  invertX: boolean;
  /** Invert vertical axis */
  invertY: boolean;
  /** Reference half-angle (degrees) for full horizontal span at sensX=1 */
  maxAngleX: number;
  /** Reference half-angle (degrees) for full vertical span at sensY=1 */
  maxAngleY: number;
}

export interface ExternalPacket {
  // Direct coordinates (0..1 normalized or pixels)
  x?: number;
  y?: number;
  coordSpace?: 'normalized' | 'pixels';

  // Euler angles in degrees (ESP32 / MPU6050 / BNO055)
  yaw?: number;
  pitch?: number;
  roll?: number;

  // Delta / gyroscope angular velocities
  dx?: number;
  dy?: number;
  gx?: number;
  gy?: number;

  // Quaternion orientation
  qw?: number;
  qx?: number;
  qy?: number;
  qz?: number;
  quat?: [number, number, number, number];

  // Trigger / spray state aliases
  active?: boolean | number;
  spray?: boolean | number;
  button?: boolean | number;

  // Analog intensity / pressure aliases (0..1)
  intensity?: number;
  pressure?: number;

  // Optional remote control triggers
  calibrate?: boolean;
}

export interface WheelControlEvent {
  deltaY: number;
  shiftKey: boolean;
}

export interface InputProviderEvents {
  onStateChange: (state: InputState) => void;
  onWheel?: (event: WheelControlEvent) => void;
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
  onRemoteCalibrate?: () => void;
  onSignalLost?: (reason: string) => void;
  onSignalActive?: () => void;
}

export interface InputProvider {
  readonly source: InputSource;
  start(): void;
  stop(): void;
  setViewportSize(width: number, height: number): void;
  getState(): InputState;
}

export function createEmptyClampEdges(): ClampEdges {
  return {
    left: false,
    right: false,
    top: false,
    bottom: false,
    overshootX: 0,
    overshootY: 0,
  };
}

export function createDefaultImuConfig(): ImuConfig {
  return {
    sensX: 1.25,
    sensY: 1.25,
    deadzone: 0.004,
    smoothing: 0.55,
    invertX: false,
    invertY: false,
    maxAngleX: 40,
    maxAngleY: 28,
  };
}
