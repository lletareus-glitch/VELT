import {
  AuthChallenge,
  DeviceAuthRequest,
  DeviceAuthResult,
  GuardMode,
  GuardRuntimeKind,
  HwidMatchResult,
  HwidSnapshot,
  IntegrityCheckResult,
  LicenseDeviceBinding,
  LicenseHwidBinding,
  LicenseModuleId,
  LicenseVerificationResult,
  ResourceDecryptRequest,
  UpdateVerifyRequest,
  UpdateVerifyResult,
} from './types';

/**
 * Hardware fingerprint provider.
 * Collects stable OS/hardware factors and computes weighted fuzzy matches so
 * minor hardware upgrades (e.g. NIC/RAM) do not immediately break a license.
 */
export interface IHwidProvider {
  /**
   * Collects and caches the local machine's hardware snapshot.
   * Called once at startup (never on the render loop).
   * @vmp VIRTUALIZATION
   */
  getSnapshot(forceRefresh?: boolean): Promise<HwidSnapshot>;

  /**
   * Compares a license's bound HWID factors against the current machine snapshot.
   * @vmp VIRTUALIZATION
   */
  match(binding: LicenseHwidBinding, current: HwidSnapshot): HwidMatchResult;
}

/**
 * Offline Ed25519 license verification and entitlement provider.
 * Executes once at app startup (and explicitly when importing a new `license.velt`).
 */
export interface ILicenseProvider {
  /**
   * Loads `license.velt` from `filePath` and verifies schema, Ed25519 signature,
   * expiration/clock rollback, and HWID tolerance.
   * @vmp ULTRA
   */
  loadAndVerify(filePath: string): Promise<LicenseVerificationResult>;

  /**
   * Verifies raw UTF-8 bytes of a `license.velt` file (used before saving an imported file).
   * @vmp ULTRA
   */
  verifyBytes(rawBytes: Uint8Array): Promise<LicenseVerificationResult>;

  /**
   * Checks whether a given paid module is enabled under the cached verified license.
   * Pure in-memory lookup (O(1) / no crypto or I/O).
   * @vmp MUTATION
   */
  hasModule(moduleId: LicenseModuleId): boolean;

  /**
   * Returns the last cached verification result (or null if `loadAndVerify` has not run yet).
   */
  getCachedResult(): LicenseVerificationResult | null;
}

/**
 * One-time ESP32-C3 controller authenticator using HMAC-SHA256 challenge-response.
 * Runs strictly ONCE when a controller connects; after `AUTH_OK`, the bridge streams
 * raw coordinate/IMU frames without touching this provider.
 */
export interface IDeviceAuthenticator {
  /**
   * Registers paired controller bindings extracted from a verified `license.velt`
   * (or from a dev registry in MVP mode).
   * @vmp VIRTUALIZATION
   */
  loadDeviceBindings(bindings: LicenseDeviceBinding[]): void;

  /**
   * Registers a raw plaintext secret for local MVP/dev testing ONLY.
   * Must be a no-op / rejected in production native builds.
   */
  registerDevSecret?(deviceSerial: string, secretHex: string): void;

  /**
   * Generates a single-use, short-lived 256-bit CSPRNG challenge for a connecting device.
   * @vmp MUTATION
   */
  createChallenge(deviceSerial: string): AuthChallenge;

  /**
   * Verifies the controller's HMAC-SHA256 response in constant time and burns the nonce.
   * @vmp ULTRA
   */
  verifyResponse(request: DeviceAuthRequest): DeviceAuthResult;

  /**
   * Removes expired pending challenges to keep memory bounded.
   */
  pruneExpiredChallenges(nowMs?: number): void;
}

/**
 * Architectural hook for verifying application binary integrity and signed updates.
 * Always executed asynchronously off the rendering hot path.
 */
export interface IIntegrityProvider {
  /**
   * Verifies critical bundled files against a signed manifest (Ed25519).
   * @vmp VIRTUALIZATION
   */
  verifyAppIntegrity(appRootDir: string): Promise<IntegrityCheckResult>;

  /**
   * Verifies an update package manifest signature (Ed25519) and installer SHA-256 digest.
   * @vmp ULTRA
   */
  verifyUpdate(request: UpdateVerifyRequest): Promise<UpdateVerifyResult>;
}

/**
 * Architectural hook for decrypting optional protected assets (AES-256-GCM).
 * Used only at asset load time (e.g. premium brush packs), never per frame.
 */
export interface IResourceCryptoProvider {
  /**
   * Decrypts an AES-256-GCM payload using keys kept exclusively inside `velt_guard`.
   * @vmp ULTRA
   */
  decryptResource(request: ResourceDecryptRequest): Uint8Array | null;
}

export interface GuardRuntimeInfo {
  runtime: GuardRuntimeKind;
  mode: GuardMode;
  abiVersion: number;
  buildWatermark: string;
}

/**
 * Top-level facade isolating all security-sensitive functionality behind one boundary.
 * Backed by MVP TypeScript stubs today and `velt_guard.node` (C++ N-API + VMProtect) later.
 */
export interface IVeltGuard {
  readonly hwid: IHwidProvider;
  readonly license: ILicenseProvider;
  readonly devices: IDeviceAuthenticator;
  readonly integrity: IIntegrityProvider;
  readonly resources: IResourceCryptoProvider;

  getRuntimeInfo(): GuardRuntimeInfo;
  dispose(): void;
}
