import {
  ClampEdges,
  ExternalPacket,
  ImuConfig,
  RawTelemetry,
  createDefaultImuConfig,
  createEmptyClampEdges,
} from './types';

interface Quaternion {
  w: number;
  x: number;
  y: number;
  z: number;
}

export interface ProcessedExternalPosition {
  normX: number;
  normY: number;
  isClamped: boolean;
  clampEdges: ClampEdges;
  telemetry: RawTelemetry;
}

const RAD_TO_DEG = 180 / Math.PI;

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wrapAngleDeg(angle: number): number {
  let wrapped = ((angle + 180) % 360 + 360) % 360 - 180;
  if (wrapped < -180) wrapped += 360;
  return wrapped;
}

function normalizeQuat(q: Quaternion): Quaternion {
  const len = Math.hypot(q.w, q.x, q.y, q.z);
  if (len < 1e-8) return { w: 1, x: 0, y: 0, z: 0 };
  return { w: q.w / len, x: q.x / len, y: q.y / len, z: q.z / len };
}

function conjugateQuat(q: Quaternion): Quaternion {
  return { w: q.w, x: -q.x, y: -q.y, z: -q.z };
}

function multiplyQuat(a: Quaternion, b: Quaternion): Quaternion {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

/**
 * Converts a relative quaternion into yaw / pitch / roll angles in degrees.
 * Standard Z-Y-X (Tait-Bryan) aviation convention used by MPU6050 / BNO055 DMP.
 */
function quatToEulerDeg(q: Quaternion): { yaw: number; pitch: number; roll: number } {
  const sinrCosp = 2 * (q.w * q.x + q.y * q.z);
  const cosrCosp = 1 - 2 * (q.x * q.x + q.y * q.y);
  const roll = Math.atan2(sinrCosp, cosrCosp) * RAD_TO_DEG;

  const sinp = clamp(2 * (q.w * q.y - q.z * q.x), -1, 1);
  const pitch = Math.asin(sinp) * RAD_TO_DEG;

  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  const yaw = Math.atan2(sinyCosp, cosyCosp) * RAD_TO_DEG;

  return { yaw, pitch, roll };
}

/**
 * IMU Calibration, Deadzone, EMA Low-Pass Filtering & Edge Clamping processor.
 * Supports Euler angles (yaw/pitch/roll), Quaternions, Gyro/Delta (dx/dy),
 * and direct normalized/pixel coordinates.
 */
export class ImuProcessor {
  private config: ImuConfig;

  // Calibration reference values
  private hasEulerZero = false;
  private zeroYaw = 0;
  private zeroPitch = 0;
  private zeroRoll = 0;

  private hasQuatZero = false;
  private zeroQuat: Quaternion = { w: 1, x: 0, y: 0, z: 0 };

  // Latest raw sensor readings (so "Calibrate Center" can capture current pose immediately)
  private lastRawYaw: number | null = null;
  private lastRawPitch: number | null = null;
  private lastRawRoll: number | null = null;
  private lastRawQuat: Quaternion | null = null;
  private lastDirectNormX: number | null = null;
  private lastDirectNormY: number | null = null;
  private directOffsetX = 0;
  private directOffsetY = 0;

  // Integrated position for delta / gyroscope input
  private integratedX = 0.5;
  private integratedY = 0.5;

  // Filter state
  private initialized = false;
  private settledX = 0.5;
  private settledY = 0.5;
  private smoothedX = 0.5;
  private smoothedY = 0.5;

  // Packet rate tracking (Hz)
  private packetTimestamps: number[] = [];

  constructor(initialConfig?: Partial<ImuConfig>) {
    this.config = { ...createDefaultImuConfig(), ...initialConfig };
  }

  public getConfig(): ImuConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<ImuConfig>): void {
    const sensX = isFiniteNum(patch.sensX) ? patch.sensX : this.config.sensX;
    const sensY = isFiniteNum(patch.sensY) ? patch.sensY : this.config.sensY;
    const deadzone = isFiniteNum(patch.deadzone) ? patch.deadzone : this.config.deadzone;
    const smoothing = isFiniteNum(patch.smoothing) ? patch.smoothing : this.config.smoothing;
    const maxAngleX = isFiniteNum(patch.maxAngleX) ? patch.maxAngleX : this.config.maxAngleX;
    const maxAngleY = isFiniteNum(patch.maxAngleY) ? patch.maxAngleY : this.config.maxAngleY;

    this.config = {
      ...this.config,
      invertX: typeof patch.invertX === 'boolean' ? patch.invertX : this.config.invertX,
      invertY: typeof patch.invertY === 'boolean' ? patch.invertY : this.config.invertY,
      sensX: clamp(sensX, 0.1, 6.0),
      sensY: clamp(sensY, 0.1, 6.0),
      deadzone: clamp(deadzone, 0, 0.08),
      smoothing: clamp(smoothing, 0, 0.95),
      maxAngleX: clamp(maxAngleX, 1, 180),
      maxAngleY: clamp(maxAngleY, 1, 180),
    };
  }

  /**
   * Resets current controller orientation/position to canvas center (0.5, 0.5).
   * Compensates starting angle and accumulated gyroscope drift.
   */
  public calibrateCenter(): ProcessedExternalPosition {
    if (this.lastRawYaw !== null && this.lastRawPitch !== null) {
      this.zeroYaw = this.lastRawYaw;
      this.zeroPitch = this.lastRawPitch;
      this.zeroRoll = this.lastRawRoll ?? 0;
      this.hasEulerZero = true;
    } else {
      this.hasEulerZero = false;
    }

    if (this.lastRawQuat !== null) {
      this.zeroQuat = { ...this.lastRawQuat };
      this.hasQuatZero = true;
    } else {
      this.hasQuatZero = false;
    }

    if (this.lastDirectNormX !== null && this.lastDirectNormY !== null) {
      this.directOffsetX = 0.5 - this.lastDirectNormX;
      this.directOffsetY = 0.5 - this.lastDirectNormY;
    } else {
      this.directOffsetX = 0;
      this.directOffsetY = 0;
    }

    this.integratedX = 0.5;
    this.integratedY = 0.5;
    this.settledX = 0.5;
    this.settledY = 0.5;
    this.smoothedX = 0.5;
    this.smoothedY = 0.5;
    this.initialized = true;

    return {
      normX: 0.5,
      normY: 0.5,
      isClamped: false,
      clampEdges: createEmptyClampEdges(),
      telemetry: {
        packetType: 'none',
        yaw: 0,
        pitch: 0,
        roll: 0,
        rawNormX: 0.5,
        rawNormY: 0.5,
        hz: this.computeHz(performance.now()),
      },
    };
  }

  public resetDirectOffset(): void {
    this.directOffsetX = 0;
    this.directOffsetY = 0;
  }

  public processPacket(
    packet: ExternalPacket,
    viewportWidth: number,
    viewportHeight: number,
    now: number = performance.now()
  ): ProcessedExternalPosition | null {
    const hz = this.trackPacketHz(now);
    const signX = this.config.invertX ? -1 : 1;
    const signY = this.config.invertY ? -1 : 1;

    let rawTargetX: number | null = null;
    let rawTargetY: number | null = null;
    let telemetry: RawTelemetry = { packetType: 'none', hz };
    let isDeltaMode = false;

    // 1. Direct coordinates: { x, y }
    if (isFiniteNum(packet.x) && isFiniteNum(packet.y)) {
      const isPixels =
        packet.coordSpace === 'pixels' ||
        (packet.coordSpace !== 'normalized' && (Math.abs(packet.x) > 1.5 || Math.abs(packet.y) > 1.5));

      const baseNormX = isPixels
        ? viewportWidth > 0 ? packet.x / viewportWidth : 0.5
        : packet.x;
      const baseNormY = isPixels
        ? viewportHeight > 0 ? packet.y / viewportHeight : 0.5
        : packet.y;

      this.lastDirectNormX = baseNormX;
      this.lastDirectNormY = baseNormY;

      rawTargetX = baseNormX + this.directOffsetX;
      rawTargetY = baseNormY + this.directOffsetY;

      if (this.config.invertX) rawTargetX = 1 - rawTargetX;
      if (this.config.invertY) rawTargetY = 1 - rawTargetY;

      telemetry = {
        packetType: 'coords',
        rawNormX: rawTargetX,
        rawNormY: rawTargetY,
        hz,
      };
    }
    // 2. Quaternion orientation: { qw, qx, qy, qz } or { quat: [w, x, y, z] }
    else if (
      (isFiniteNum(packet.qw) &&
        isFiniteNum(packet.qx) &&
        isFiniteNum(packet.qy) &&
        isFiniteNum(packet.qz)) ||
      (Array.isArray(packet.quat) &&
        packet.quat.length === 4 &&
        packet.quat.every((v) => isFiniteNum(v)))
    ) {
      const qRaw: Quaternion = Array.isArray(packet.quat)
        ? { w: packet.quat[0], x: packet.quat[1], y: packet.quat[2], z: packet.quat[3] }
        : { w: packet.qw!, x: packet.qx!, y: packet.qy!, z: packet.qz! };

      const qNorm = normalizeQuat(qRaw);
      this.lastRawQuat = qNorm;

      // Auto-zero on first quaternion packet
      if (!this.hasQuatZero) {
        this.zeroQuat = qNorm;
        this.hasQuatZero = true;
      }

      const qRel = multiplyQuat(conjugateQuat(this.zeroQuat), qNorm);
      const euler = quatToEulerDeg(qRel);

      rawTargetX = 0.5 + (euler.yaw / this.config.maxAngleX) * 0.5 * this.config.sensX * signX;
      rawTargetY = 0.5 - (euler.pitch / this.config.maxAngleY) * 0.5 * this.config.sensY * signY;

      telemetry = {
        packetType: 'quaternion',
        yaw: euler.yaw,
        pitch: euler.pitch,
        roll: euler.roll,
        rawNormX: rawTargetX,
        rawNormY: rawTargetY,
        hz,
      };
    }
    // 3. Euler angles: { yaw, pitch, roll? }
    else if (isFiniteNum(packet.yaw) && isFiniteNum(packet.pitch)) {
      this.lastRawYaw = packet.yaw;
      this.lastRawPitch = packet.pitch;
      this.lastRawRoll = isFiniteNum(packet.roll) ? packet.roll : 0;

      // Auto-zero on first Euler packet so cursor starts comfortably at center
      if (!this.hasEulerZero) {
        this.zeroYaw = packet.yaw;
        this.zeroPitch = packet.pitch;
        this.zeroRoll = this.lastRawRoll;
        this.hasEulerZero = true;
      }

      const relYaw = wrapAngleDeg(packet.yaw - this.zeroYaw);
      const relPitch = wrapAngleDeg(packet.pitch - this.zeroPitch);
      const relRoll = wrapAngleDeg(this.lastRawRoll - this.zeroRoll);

      rawTargetX = 0.5 + (relYaw / this.config.maxAngleX) * 0.5 * this.config.sensX * signX;
      rawTargetY = 0.5 - (relPitch / this.config.maxAngleY) * 0.5 * this.config.sensY * signY;

      telemetry = {
        packetType: 'euler',
        yaw: relYaw,
        pitch: relPitch,
        roll: relRoll,
        rawNormX: rawTargetX,
        rawNormY: rawTargetY,
        hz,
      };
    }
    // 4. Delta / Gyroscope increments: { dx, dy } or { gx, gy }
    else if (
      (isFiniteNum(packet.dx) && isFiniteNum(packet.dy)) ||
      (isFiniteNum(packet.gx) && isFiniteNum(packet.gy))
    ) {
      isDeltaMode = true;
      const dxRaw = isFiniteNum(packet.dx) ? packet.dx : packet.gx!;
      const dyRaw = isFiniteNum(packet.dy) ? packet.dy : packet.gy!;

      // Scale deltas into normalized viewport units
      let stepX = dxRaw * 0.01 * this.config.sensX * signX;
      let stepY = dyRaw * 0.01 * this.config.sensY * signY;

      // Radial deadzone to completely cancel stationary gyro bias/noise
      const mag = Math.hypot(stepX, stepY);
      const dz = this.config.deadzone * 0.5;
      if (mag <= dz) {
        stepX = 0;
        stepY = 0;
      } else if (dz > 0) {
        const scale = (mag - dz) / mag;
        stepX *= scale;
        stepY *= scale;
      }

      // Allow slight overshoot past [0..1] so edge clamp indicator activates smoothly,
      // while capping accumulation so the user doesn't have to wind back far.
      this.integratedX = clamp(this.integratedX + stepX, -0.18, 1.18);
      this.integratedY = clamp(this.integratedY + stepY, -0.18, 1.18);

      rawTargetX = this.integratedX;
      rawTargetY = this.integratedY;

      telemetry = {
        packetType: 'delta',
        dx: dxRaw,
        dy: dyRaw,
        rawNormX: rawTargetX,
        rawNormY: rawTargetY,
        hz,
      };
    }

    if (!isFiniteNum(rawTargetX) || !isFiniteNum(rawTargetY)) {
      return null;
    }

    // Initialize filter without cold-start lag
    if (!this.initialized) {
      this.settledX = rawTargetX;
      this.settledY = rawTargetY;
      this.smoothedX = rawTargetX;
      this.smoothedY = rawTargetY;
      this.initialized = true;
    }

    // Anti-jitter deadzone hysteresis for absolute modes
    if (!isDeltaMode && this.config.deadzone > 0) {
      const dist = Math.hypot(rawTargetX - this.settledX, rawTargetY - this.settledY);
      if (dist > this.config.deadzone) {
        // Pull settled point smoothly while maintaining deadzone margin
        const pull = (dist - this.config.deadzone) / dist;
        this.settledX += (rawTargetX - this.settledX) * pull;
        this.settledY += (rawTargetY - this.settledY) * pull;
      }
    } else {
      this.settledX = rawTargetX;
      this.settledY = rawTargetY;
    }

    // EMA Low-Pass Filter (smoothing = 0 -> alpha = 1 instant; smoothing = 0.9 -> alpha = 0.1)
    const alpha = clamp(1 - this.config.smoothing, 0.05, 1.0);
    this.smoothedX += alpha * (this.settledX - this.smoothedX);
    this.smoothedY += alpha * (this.settledY - this.smoothedY);

    // Clamp to [0..1] canvas bounds and collect edge overshoot metadata for HUD indicator
    const overshootX =
      this.smoothedX < 0 ? -this.smoothedX : this.smoothedX > 1 ? this.smoothedX - 1 : 0;
    const overshootY =
      this.smoothedY < 0 ? -this.smoothedY : this.smoothedY > 1 ? this.smoothedY - 1 : 0;

    const clampEdges: ClampEdges = {
      left: this.smoothedX < 0,
      right: this.smoothedX > 1,
      top: this.smoothedY < 0,
      bottom: this.smoothedY > 1,
      overshootX,
      overshootY,
    };

    const isClamped = clampEdges.left || clampEdges.right || clampEdges.top || clampEdges.bottom;

    return {
      normX: clamp(this.smoothedX, 0, 1),
      normY: clamp(this.smoothedY, 0, 1),
      isClamped,
      clampEdges,
      telemetry,
    };
  }

  private trackPacketHz(now: number): number {
    this.packetTimestamps.push(now);
    const cutoff = now - 1000;
    while (this.packetTimestamps.length > 0 && this.packetTimestamps[0] < cutoff) {
      this.packetTimestamps.shift();
    }
    return this.packetTimestamps.length;
  }

  private computeHz(now: number): number {
    const cutoff = now - 1000;
    while (this.packetTimestamps.length > 0 && this.packetTimestamps[0] < cutoff) {
      this.packetTimestamps.shift();
    }
    return this.packetTimestamps.length;
  }
}
