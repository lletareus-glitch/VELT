import fsp from 'node:fs/promises';
import {
  GuardRuntimeInfo,
  IDeviceAuthenticator,
  IHwidProvider,
  IIntegrityProvider,
  ILicenseProvider,
  IResourceCryptoProvider,
  IVeltGuard,
} from '../interfaces';
import {
  AuthChallenge,
  DeviceAuthRequest,
  DeviceAuthResult,
  GuardMode,
  HwidMatchResult,
  HwidSnapshot,
  IntegrityCheckResult,
  LicenseDeviceBinding,
  LicenseHwidBinding,
  LicenseModuleId,
  LicenseVerificationResult,
  NativeVeltGuardAddon,
  ResourceDecryptRequest,
  UpdateVerifyRequest,
  UpdateVerifyResult,
} from '../types';

export const EXPECTED_NATIVE_ABI_VERSION = 1;

/**
 * Drop-in adapter wrapping the future compiled C++ N-API addon (`velt_guard.node`).
 *
 * Notice that `electron/main.cjs` only talks to `IVeltGuard`. When the C++ addon is
 * compiled and protected with VMProtect, `createVeltGuard()` returns this adapter with
 * zero changes required in main process IPC, preload, renderer, or bridge.
 */
function parseNativeJson<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(`velt_guard.node returned invalid JSON for ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export class NativeGuardAdapter implements IVeltGuard {
  public readonly hwid: IHwidProvider;
  public readonly license: ILicenseProvider;
  public readonly devices: IDeviceAuthenticator;
  public readonly integrity: IIntegrityProvider;
  public readonly resources: IResourceCryptoProvider;

  private readonly addon: NativeVeltGuardAddon;
  private readonly mode: GuardMode;
  private cachedHwid: HwidSnapshot | null = null;
  private cachedLicense: LicenseVerificationResult | null = null;

  constructor(
    addon: NativeVeltGuardAddon,
    mode: GuardMode,
    getLastSeenClockMs?: () => number,
    setLastSeenClockMs?: (ms: number) => void
  ) {
    if (addon.abiVersion !== EXPECTED_NATIVE_ABI_VERSION) {
      throw new Error(
        `velt_guard.node ABI mismatch: expected ${EXPECTED_NATIVE_ABI_VERSION}, got ${addon.abiVersion}`
      );
    }
    this.addon = addon;
    this.mode = mode;

    this.hwid = {
      getSnapshot: async (forceRefresh = false): Promise<HwidSnapshot> => {
        if (this.cachedHwid && !forceRefresh) return this.cachedHwid;
        this.cachedHwid = parseNativeJson<HwidSnapshot>(this.addon.getHwidJson(), 'getHwidJson');
        return this.cachedHwid;
      },
      match: (binding: LicenseHwidBinding, current: HwidSnapshot): HwidMatchResult => {
        // In native mode, authoritative matching runs inside `verifyLicenseBytes` in C++.
        const matched = binding.compositeHash === current.compositeHash;
        return {
          matched,
          score: matched ? 1 : 0,
          threshold: binding.minMatchScore || 0.65,
          matchedFactors: matched ? current.factors.map((f) => f.key) : [],
          mismatchedFactors: matched ? [] : current.factors.map((f) => f.key),
        };
      },
    };

    this.license = {
      loadAndVerify: async (filePath: string): Promise<LicenseVerificationResult> => {
        try {
          const bytes = await fsp.readFile(filePath);
          const result = await this.license.verifyBytes(new Uint8Array(bytes));
          this.cachedLicense = result;
          return result;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          const result: LicenseVerificationResult = {
            publicInfo: {
              status: code === 'ENOENT' ? 'missing' : 'malformed',
              isValid: false,
              isMvpStub: false,
              licenseId: null,
              customerName: null,
              plan: 'unlicensed',
              modules: [],
              maxControllers: 0,
              expiresAt: null,
              watermarkId: null,
              reason:
                code === 'ENOENT'
                  ? 'Файл лицензии license.velt не найден'
                  : 'Не удалось прочитать файл лицензии',
            },
            payload: null,
            hwidMatch: null,
            verifiedAtMs: Date.now(),
          };
          this.cachedLicense = result;
          return result;
        }
      },
      verifyBytes: async (rawBytes: Uint8Array): Promise<LicenseVerificationResult> => {
        const lastSeen = getLastSeenClockMs ? getLastSeenClockMs() : 0;
        const result = parseNativeJson<LicenseVerificationResult>(
          this.addon.verifyLicenseBytes(rawBytes, lastSeen),
          'verifyLicenseBytes'
        );
        if (result.publicInfo.isValid && setLastSeenClockMs && result.verifiedAtMs > lastSeen) {
          setLastSeenClockMs(result.verifiedAtMs);
        }
        return result;
      },
      hasModule: (moduleId: LicenseModuleId): boolean => {
        if (!this.cachedLicense?.publicInfo.isValid) return false;
        return this.cachedLicense.publicInfo.modules.includes(moduleId);
      },
      getCachedResult: (): LicenseVerificationResult | null => this.cachedLicense,
    };

    this.devices = {
      loadDeviceBindings: (bindings: LicenseDeviceBinding[]): void => {
        if (!this.addon.registerDeviceSecret) return;
        for (const b of bindings) {
          if (b.serial && b.secretEnc) {
            this.addon.registerDeviceSecret(b.serial, b.secretEnc);
          }
        }
      },
      createChallenge: (deviceSerial: string): AuthChallenge => {
        return parseNativeJson<AuthChallenge>(
          this.addon.createChallengeJson(deviceSerial),
          'createChallengeJson'
        );
      },
      verifyResponse: (request: DeviceAuthRequest): DeviceAuthResult => {
        return parseNativeJson<DeviceAuthResult>(
          this.addon.verifyDeviceResponseJson(
            request.challengeId,
            request.deviceSerial,
            request.firmwareVersion || '0.0.0',
            request.hmacHex
          ),
          'verifyDeviceResponseJson'
        );
      },
      pruneExpiredChallenges: (): void => {
        // Managed internally inside the C++ addon on each challenge allocation.
      },
    };

    this.integrity = {
      verifyAppIntegrity: async (appRootDir: string): Promise<IntegrityCheckResult> => {
        return parseNativeJson<IntegrityCheckResult>(
          this.addon.verifyAppIntegrityJson(appRootDir),
          'verifyAppIntegrityJson'
        );
      },
      verifyUpdate: async (request: UpdateVerifyRequest): Promise<UpdateVerifyResult> => {
        const sig = Buffer.from(request.signatureB64, 'base64url');
        const rc = this.addon.verifyUpdateManifest(
          request.manifestBytes,
          new Uint8Array(sig),
          request.artifactSha256Hex,
          request.actualSha256Hex
        );
        return rc === 0
          ? { ok: true }
          : { ok: false, reason: `Native update verification failed (code=${rc})` };
      },
    };

    this.resources = {
      decryptResource: (request: ResourceDecryptRequest): Uint8Array | null => {
        return this.addon.decryptResource(
          request.resourceId,
          request.nonce,
          request.ciphertext,
          request.authTag
        );
      },
    };
  }

  public getRuntimeInfo(): GuardRuntimeInfo {
    return {
      runtime: 'native-napi',
      mode: this.mode,
      abiVersion: this.addon.abiVersion,
      buildWatermark: this.addon.buildWatermark,
    };
  }

  public dispose(): void {
    this.addon.dispose?.();
    this.cachedHwid = null;
    this.cachedLicense = null;
  }
}
