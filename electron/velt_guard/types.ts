/**
 * Core security & licensing domain types for the isolated `velt_guard` module.
 *
 * Security invariants:
 * - Types ending in `Public*` are safe to cross Electron IPC into the untrusted renderer.
 * - Types containing secrets, raw hardware probes, or verification keys MUST stay inside
 *   Electron main process / `velt_guard` (or the future C++ N-API `.node` addon).
 */

export type GuardRuntimeKind = 'mvp-ts-stub' | 'native-napi';

export type GuardMode = 'mvp' | 'strict';

/**
 * VMProtect migration priority annotation (used when porting `velt_guard` to C++ N-API).
 */
export type VmpProtectionTier = 'ULTRA' | 'VIRTUALIZATION' | 'MUTATION' | 'NONE';

export type LicenseModuleId =
  | 'core'
  | 'pro_brushes'
  | 'custom_stamps'
  | 'text_fx'
  | 'multi_controller'
  | 'kiosk_branding'
  | 'classroom_sync';

export type LicenseStatus =
  | 'valid'
  | 'valid_mvp_stub'
  | 'missing'
  | 'malformed'
  | 'invalid_signature'
  | 'hwid_mismatch'
  | 'expired'
  | 'clock_tampered'
  | 'revoked';

// ==================== HWID (Hardware Binding) ====================

export type HwidFactorKey =
  | 'cpu'
  | 'motherboard'
  | 'disk'
  | 'machine_guid'
  | 'mac';

export interface HwidFactor {
  key: HwidFactorKey;
  /** Weight in fuzzy tolerance scoring (sum of present weights determines denominator) */
  weight: number;
  /** Salted SHA-256 digest of the normalized hardware factor (never raw serial in license) */
  hash: string;
}

export interface HwidSnapshot {
  /** Schema version of the HWID algorithm (allows evolving probe logic without breaking licenses) */
  version: 1;
  /** Composite SHA-256 hex digest of all ordered factor hashes */
  compositeHash: string;
  /** Human-readable short activation code shown to teacher/admin (e.g. VELT-8F3A-19C2-7B04) */
  activationCode: string;
  /** Individual weighted factor digests used for fuzzy partial-upgrade matching */
  factors: HwidFactor[];
}

export interface HwidMatchResult {
  matched: boolean;
  /** Weighted match score in [0..1] */
  score: number;
  /** Minimum required score for match (e.g. 0.65 allows replacing 1 minor component like RAM/NIC/disk) */
  threshold: number;
  matchedFactors: HwidFactorKey[];
  mismatchedFactors: HwidFactorKey[];
}

// ==================== License File (`license.velt`) ====================

export interface LicenseDeviceBinding {
  /** Unique ESP32-C3 hardware serial (e.g. VLT-C3-2026-000142) */
  serial: string;
  /**
   * Optional per-device secret encrypted with AES-256-GCM (base64url nonce.ciphertext.tag)
   * under the build/client key held inside `velt_guard` (so stealing one client's license
   * never exposes other clients' controllers, and offline HMAC auth works without a server).
   */
  secretEnc?: string;
  /** Handshake algorithm identifier; enables future migration to asymmetric `ecdsa-p256-v2` */
  alg: 'hmac-sha256-v1' | 'ecdsa-p256-v2';
}

export interface LicenseHwidBinding {
  version: 1;
  compositeHash: string;
  /** Map of HwidFactorKey -> salted SHA-256 hex digest */
  factors: Partial<Record<HwidFactorKey, string>>;
  /** Required weighted match ratio in [0..1], default 0.65 */
  minMatchScore: number;
}

export interface LicensePayloadV1 {
  /** Schema version */
  v: 1;
  /** Globally unique license UUID */
  licenseId: string;
  /** Ed25519 signing key identifier (for seamless key rotation) */
  kid: string;
  /** Customer / school display name */
  customerName: string;
  /** License tier / plan slug (e.g. 'school_single', 'campus_5', 'exhibition_pro') */
  plan: string;
  /** Enabled feature modules */
  modules: LicenseModuleId[];
  /** Maximum simultaneous authenticated ESP32-C3 controllers */
  maxControllers: number;
  /** ISO-8601 UTC issuance timestamp */
  issuedAt: string;
  /** ISO-8601 UTC expiration timestamp, or null for perpetual license */
  expiresAt: string | null;
  /** Optional offline soft-warning date before hard expiry (ISO-8601 UTC) */
  graceUntil?: string | null;
  /** Hardware binding descriptor (null only for special lab/dev master licenses) */
  hwid: LicenseHwidBinding | null;
  /** Paired ESP32-C3 controllers allowed offline */
  devices: LicenseDeviceBinding[];
  /** Monotonic revocation/transfer generation (incremented on every HWID transfer) */
  transferSeq: number;
  /** Invisible per-client build/license watermark identifier for leak tracing */
  watermarkId: string;
}

/**
 * On-disk canonical JSON envelope stored as `license.velt`.
 * The Ed25519 signature is computed strictly over the UTF-8 bytes of `payloadB64`
 * (base64url-encoded JCS/canonical JSON of `LicensePayloadV1`) prefixed with the
 * domain separator `"VELT-LICENSE-V1\n"` to prevent cross-protocol signature reuse.
 */
export interface LicenseFileV1 {
  format: 'velt-license';
  v: 1;
  alg: 'Ed25519';
  kid: string;
  /** base64url(UTF-8 canonical JSON of LicensePayloadV1) */
  payloadB64: string;
  /** base64url(64-byte raw Ed25519 signature) */
  sigB64: string;
}

/**
 * Sanitized license summary safe to pass across IPC to the renderer.
 * Contains NO secrets, NO raw device keys, and NO HWID factor hashes.
 */
export interface PublicLicenseInfo {
  status: LicenseStatus;
  isValid: boolean;
  isMvpStub: boolean;
  licenseId: string | null;
  customerName: string | null;
  plan: string;
  modules: LicenseModuleId[];
  maxControllers: number;
  expiresAt: string | null;
  watermarkId: string | null;
  /** Human-readable reason in Russian/English when invalid or in stub mode */
  reason?: string;
}

export interface LicenseVerificationResult {
  publicInfo: PublicLicenseInfo;
  /** Present only when payload parsed cleanly (internal to main process / velt_guard) */
  payload: LicensePayloadV1 | null;
  /** HWID match breakdown (internal diagnostic; never exposed raw to renderer) */
  hwidMatch: HwidMatchResult | null;
  /** Monotonic timestamp (ms) when verification ran */
  verifiedAtMs: number;
}

// ==================== Controller Handshake (ESP32-C3) ====================

export type DeviceAuthStatus =
  | 'authenticated'
  | 'authenticated_mvp_bypass'
  | 'unknown_device'
  | 'challenge_missing'
  | 'challenge_expired'
  | 'invalid_signature'
  | 'rate_limited'
  | 'protocol_error';

export interface AuthChallenge {
  /** Opaque challenge ID bound to a single connection/attempt */
  challengeId: string;
  /** 32-byte CSPRNG nonce encoded as lowercase hex (64 chars) */
  nonceHex: string;
  /** Unix epoch milliseconds when challenge was issued */
  issuedAtMs: number;
  /** Unix epoch milliseconds when challenge expires (e.g. +5000 ms) */
  expiresAtMs: number;
  alg: 'hmac-sha256-v1';
}

export interface DeviceAuthRequest {
  challengeId: string;
  deviceSerial: string;
  firmwareVersion?: string;
  /**
   * Lowercase hex HMAC-SHA256 digest:
   *   HMAC-SHA256(key = device_secret,
   *               msg = "VELT-AUTH-V1\n" + device_serial + "\n" + nonce_hex + "\n" + fw_version)
   */
  hmacHex: string;
}

export interface DeviceAuthSession {
  sessionId: string;
  deviceSerial: string;
  firmwareVersion: string;
  authenticatedAtMs: number;
}

export interface DeviceAuthResult {
  status: DeviceAuthStatus;
  ok: boolean;
  session?: DeviceAuthSession;
  reason?: string;
}

// ==================== Integrity, Updates & Resource Crypto ====================

export interface IntegrityCheckResult {
  status: 'ok' | 'stub_skipped' | 'mismatch' | 'manifest_missing' | 'invalid_signature';
  checkedFiles: number;
  mismatchedFiles: string[];
  checkedAtMs: number;
}

export interface UpdateVerifyRequest {
  /** Raw UTF-8 bytes or string of the update manifest JSON (contains version, sha256, size) */
  manifestBytes: Uint8Array;
  /** base64url 64-byte Ed25519 signature over domain-separated manifest bytes */
  signatureB64: string;
  /** Expected SHA-256 hex of the downloaded installer artifact */
  artifactSha256Hex: string;
  /** Actual SHA-256 hex computed over the downloaded file on disk */
  actualSha256Hex: string;
}

export interface UpdateVerifyResult {
  ok: boolean;
  reason?: string;
}

export interface ResourceDecryptRequest {
  /** Logical asset identifier (used as AES-256-GCM AAD to bind ciphertext to asset name) */
  resourceId: string;
  /** 12-byte (96-bit) IV/nonce */
  nonce: Uint8Array;
  /** Ciphertext bytes */
  ciphertext: Uint8Array;
  /** 16-byte (128-bit) GCM authentication tag */
  authTag: Uint8Array;
}

// ==================== Public IPC Snapshot ====================

export interface PublicSecurityState {
  runtime: GuardRuntimeKind;
  mode: GuardMode;
  /** Short activation code for offline activation / license transfer */
  activationCode: string;
  license: PublicLicenseInfo;
  integrityStatus: IntegrityCheckResult['status'];
  checkedAtMs: number;
}

// ==================== Native C++ N-API Addon ABI ====================

/**
 * Flat ABI contract implemented by the future C++ N-API addon (`velt_guard.node`).
 * All inputs/outputs are plain primitives or Buffers to minimize JS<->C++ boundary surface
 * and simplify VMProtect virtualization inside C++.
 */
export interface NativeVeltGuardAddon {
  readonly abiVersion: number;
  readonly buildWatermark: string;
  getHwidJson(): string;
  verifyLicenseBytes(licenseUtf8: Uint8Array, lastSeenClockMs: number): string;
  createChallengeJson(deviceSerial: string): string;
  verifyDeviceResponseJson(
    challengeId: string,
    deviceSerial: string,
    firmwareVersion: string,
    hmacHex: string
  ): string;
  registerDeviceSecret?(deviceSerial: string, secretEnc: string): number;
  verifyUpdateManifest(
    manifestBytes: Uint8Array,
    signatureBytes: Uint8Array,
    expectedSha256Hex: string,
    actualSha256Hex: string
  ): number;
  verifyAppIntegrityJson(appRootDir: string): string;
  decryptResource(
    resourceId: string,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
    authTag: Uint8Array
  ): Uint8Array | null;
  dispose?(): void;
}
