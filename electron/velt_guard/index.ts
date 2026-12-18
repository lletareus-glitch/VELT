import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  GuardRuntimeInfo,
  IVeltGuard,
} from './interfaces';
import { NativeGuardAdapter } from './native/NativeGuardAdapter';
import {
  MvpDeviceAuthenticator,
  computeDeviceHandshakeHmac,
} from './stubs/MvpDeviceAuthenticator';
import { MvpHwidProvider } from './stubs/MvpHwidProvider';
import { MvpIntegrityProvider } from './stubs/MvpIntegrityProvider';
import { MvpLicenseProvider } from './stubs/MvpLicenseProvider';
import { MvpResourceCryptoProvider } from './stubs/MvpResourceCryptoProvider';
import {
  GuardMode,
  NativeVeltGuardAddon,
} from './types';

export * from './types';
export * from './interfaces';
export { computeDeviceHandshakeHmac };

export interface CreateVeltGuardOptions {
  /** `'mvp'` allows missing license stub & unregistered dev devices; `'strict'` enforces checks */
  mode?: GuardMode;
  /** Optional explicit path to a compiled `velt_guard.node` N-API addon */
  nativeAddonPath?: string;
  /** When true, fail startup if `velt_guard.node` cannot be loaded (for hardened release builds) */
  requireNative?: boolean;
  /** Ed25519 public keys keyed by `kid` for MVP/strict license verification */
  publicKeysPem?: Record<string, string>;
  /** Ed25519 public key for update manifest verification */
  updatePublicKeyPem?: string;
  /** Allow unregistered ESP32-C3 prototypes during MVP development */
  allowUnregisteredDevicesInMvp?: boolean;
  /** Optional 32-byte hex key for testing AES-256-GCM resource decryption */
  devResourceKeyHex?: string;
  /** Optional build watermark tag injected at CI packaging time */
  buildWatermark?: string;
  getLastSeenClockMs?: () => number;
  setLastSeenClockMs?: (ms: number) => void;
}

function tryLoadNativeAddon(addonPath?: string): NativeVeltGuardAddon | null {
  const candidates = [
    addonPath,
    path.resolve(__dirname, 'velt_guard.node'),
    path.resolve(__dirname, '..', 'native', 'velt_guard.node'),
  ].filter((p): p is string => Boolean(p));

  const req = createRequire(__filename);
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return req(candidate) as NativeVeltGuardAddon;
    } catch (err) {
      console.error(`[VELT Guard] Failed to load native addon at ${candidate}:`, err);
    }
  }
  return null;
}

/**
 * Factory creating the isolated `IVeltGuard` instance.
 *
 * Loading order:
 *  1. If a compiled `velt_guard.node` (C++ N-API + VMProtect) is present, wrap it via
 *     `NativeGuardAdapter` so all critical crypto/HWID logic executes in native code.
 *  2. Otherwise, if `requireNative` is true, throw immediately (fail-closed in production).
 *  3. Otherwise, return the TypeScript MVP stub implementation for local development.
 */
export function createVeltGuard(options: CreateVeltGuardOptions = {}): IVeltGuard {
  const mode: GuardMode =
    options.mode ?? (process.env.VELT_GUARD_MODE === 'strict' ? 'strict' : 'mvp');
  const requireNative = options.requireNative ?? process.env.VELT_REQUIRE_NATIVE_GUARD === '1';

  const nativeAddon = tryLoadNativeAddon(options.nativeAddonPath);
  if (nativeAddon) {
    return new NativeGuardAdapter(
      nativeAddon,
      mode,
      options.getLastSeenClockMs,
      options.setLastSeenClockMs
    );
  }

  if (requireNative) {
    throw new Error('[VELT Guard] Native addon velt_guard.node is required but was not found.');
  }

  const hwid = new MvpHwidProvider();
  const license = new MvpLicenseProvider({
    mode,
    hwidProvider: hwid,
    publicKeysPem: options.publicKeysPem,
    getLastSeenClockMs: options.getLastSeenClockMs,
    setLastSeenClockMs: options.setLastSeenClockMs,
  });
  const devices = new MvpDeviceAuthenticator({
    mode,
    allowUnregisteredInMvp: options.allowUnregisteredDevicesInMvp ?? true,
  });
  const integrity = new MvpIntegrityProvider({
    mode,
    updatePublicKeyPem: options.updatePublicKeyPem,
  });
  const resources = new MvpResourceCryptoProvider({
    devKeyHex: options.devResourceKeyHex,
  });

  const buildWatermark = options.buildWatermark || process.env.VELT_BUILD_WATERMARK || 'MVP-LOCAL';

  return {
    hwid,
    license,
    devices,
    integrity,
    resources,
    getRuntimeInfo(): GuardRuntimeInfo {
      return {
        runtime: 'mvp-ts-stub',
        mode,
        abiVersion: 1,
        buildWatermark,
      };
    },
    dispose(): void {
      devices.pruneExpiredChallenges(Number.MAX_SAFE_INTEGER);
    },
  };
}
