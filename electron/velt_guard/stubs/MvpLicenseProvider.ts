import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { IHwidProvider, ILicenseProvider } from '../interfaces';
import {
  GuardMode,
  LicenseFileV1,
  LicenseModuleId,
  LicensePayloadV1,
  LicenseStatus,
  LicenseVerificationResult,
} from '../types';

const LICENSE_SIGN_DOMAIN = 'VELT-LICENSE-V1\n';

/**
 * Allowed clock skew / small rollback tolerance (10 minutes) for offline PCs.
 */
const CLOCK_ROLLBACK_TOLERANCE_MS = 10 * 60 * 1000;

const MVP_DEFAULT_MODULES: LicenseModuleId[] = [
  'core',
  'pro_brushes',
  'custom_stamps',
  'text_fx',
  'multi_controller',
  'kiosk_branding',
];

export interface MvpLicenseProviderOptions {
  mode: GuardMode;
  hwidProvider: IHwidProvider;
  /**
   * Map of Ed25519 `kid` -> PEM SPKI public key (for strict verification & tests).
   * In production, this keyring is embedded inside the VMProtect-protected C++ addon,
   * never loaded from an editable config file.
   */
  publicKeysPem?: Record<string, string>;
  /** Optional getter returning the last monotonically seen UTC timestamp (for rollback checks) */
  getLastSeenClockMs?: () => number;
  /** Optional callback to persist the newly observed UTC timestamp */
  setLastSeenClockMs?: (ms: number) => void;
}

function makeFailure(
  status: LicenseStatus,
  reason: string,
  payload: LicensePayloadV1 | null = null
): LicenseVerificationResult {
  return {
    publicInfo: {
      status,
      isValid: false,
      isMvpStub: false,
      licenseId: payload?.licenseId ?? null,
      customerName: payload?.customerName ?? null,
      plan: payload?.plan ?? 'unlicensed',
      modules: [],
      maxControllers: 0,
      expiresAt: payload?.expiresAt ?? null,
      watermarkId: payload?.watermarkId ?? null,
      reason,
    },
    payload,
    hwidMatch: null,
    verifiedAtMs: Date.now(),
  };
}

function makeMvpStubValid(reason: string): LicenseVerificationResult {
  return {
    publicInfo: {
      status: 'valid_mvp_stub',
      isValid: true,
      isMvpStub: true,
      licenseId: '00000000-0000-4000-8000-000000000mvp',
      customerName: 'MVP Developer Build',
      plan: 'mvp_dev',
      modules: [...MVP_DEFAULT_MODULES],
      maxControllers: 4,
      expiresAt: null,
      watermarkId: 'MVP-DEV',
      reason,
    },
    payload: null,
    hwidMatch: null,
    verifiedAtMs: Date.now(),
  };
}

function isLicenseFileV1(value: unknown): value is LicenseFileV1 {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.format === 'velt-license' &&
    v.v === 1 &&
    v.alg === 'Ed25519' &&
    typeof v.kid === 'string' &&
    typeof v.payloadB64 === 'string' &&
    typeof v.sigB64 === 'string'
  );
}

function isValidHwidBinding(hwid: unknown): boolean {
  if (hwid === null) return true;
  if (!hwid || typeof hwid !== 'object' || Array.isArray(hwid)) return false;
  const h = hwid as Record<string, unknown>;
  return (
    h.version === 1 &&
    typeof h.compositeHash === 'string' &&
    Boolean(h.factors) &&
    typeof h.factors === 'object' &&
    !Array.isArray(h.factors) &&
    typeof h.minMatchScore === 'number' &&
    Number.isFinite(h.minMatchScore)
  );
}

function isLicensePayloadV1(value: unknown): value is LicensePayloadV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === 1 &&
    typeof p.licenseId === 'string' &&
    typeof p.kid === 'string' &&
    typeof p.customerName === 'string' &&
    typeof p.plan === 'string' &&
    Array.isArray(p.modules) &&
    p.modules.every((m) => typeof m === 'string') &&
    typeof p.maxControllers === 'number' &&
    Number.isFinite(p.maxControllers) &&
    typeof p.issuedAt === 'string' &&
    (p.expiresAt === null || typeof p.expiresAt === 'string') &&
    isValidHwidBinding(p.hwid) &&
    Array.isArray(p.devices) &&
    typeof p.transferSeq === 'number' &&
    Number.isFinite(p.transferSeq) &&
    typeof p.watermarkId === 'string'
  );
}

/**
 * MVP stub + reference Ed25519 verifier for `license.velt`.
 *
 * - In `strict` mode (or whenever a `license.velt` file IS present on disk), it parses
 *   the envelope, verifies the Ed25519 signature over `VELT-LICENSE-V1\n` + `payloadB64`,
 *   checks expiration & clock rollback, and runs weighted HWID matching.
 * - In `mvp` mode when no `license.velt` exists yet, it returns `valid_mvp_stub` so
 *   application development and classroom testing remain unblocked.
 *
 * Production migration:
 * Port `verifyBytes` into `velt_guard.node` (C++ using libsodium/OpenSSL Ed25519) and
 * mark with VMProtect ULTRA. Embed public keys in split/obfuscated static arrays.
 */
export class MvpLicenseProvider implements ILicenseProvider {
  private readonly mode: GuardMode;
  private readonly hwidProvider: IHwidProvider;
  private readonly publicKeysPem: Record<string, string>;
  private readonly getLastSeenClockMs?: () => number;
  private readonly setLastSeenClockMs?: (ms: number) => void;
  private cached: LicenseVerificationResult | null = null;

  constructor(options: MvpLicenseProviderOptions) {
    this.mode = options.mode;
    this.hwidProvider = options.hwidProvider;
    this.publicKeysPem = { ...(options.publicKeysPem ?? {}) };
    this.getLastSeenClockMs = options.getLastSeenClockMs;
    this.setLastSeenClockMs = options.setLastSeenClockMs;
  }

  public async loadAndVerify(filePath: string): Promise<LicenseVerificationResult> {
    try {
      const bytes = await fsp.readFile(filePath);
      const result = await this.verifyBytes(new Uint8Array(bytes));
      this.cached = result;
      return result;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        const result =
          this.mode === 'mvp'
            ? makeMvpStubValid('Файл license.velt не найден — активна MVP-заглушка')
            : makeFailure('missing', 'Файл лицензии license.velt не найден');
        this.cached = result;
        return result;
      }
      const result = makeFailure(
        'malformed',
        `Не удалось прочитать файл лицензии: ${err instanceof Error ? err.message : String(err)}`
      );
      this.cached = result;
      return result;
    }
  }

  public async verifyBytes(rawBytes: Uint8Array): Promise<LicenseVerificationResult> {
    let envelope: unknown;
    try {
      const text = Buffer.from(rawBytes).toString('utf8');
      envelope = JSON.parse(text);
    } catch {
      return makeFailure('malformed', 'Повреждённый JSON-формат файла license.velt');
    }

    if (!isLicenseFileV1(envelope)) {
      return makeFailure('malformed', 'Неверная структура или версия заголовка license.velt');
    }

    let payload: unknown;
    try {
      const payloadJson = Buffer.from(envelope.payloadB64, 'base64url').toString('utf8');
      payload = JSON.parse(payloadJson);
    } catch {
      return makeFailure('malformed', 'Не удалось декодировать payload лицензии');
    }

    if (!isLicensePayloadV1(payload) || payload.kid !== envelope.kid) {
      return makeFailure('malformed', 'Некорректное содержимое payload или несовпадение kid');
    }

    // 1. Ed25519 signature verification over domain-separated canonical payloadB64
    const pem = Object.hasOwn(this.publicKeysPem, envelope.kid)
      ? this.publicKeysPem[envelope.kid]
      : undefined;
    if (!pem) {
      return makeFailure(
        'invalid_signature',
        `Неизвестный идентификатор ключа подписи (kid=${envelope.kid})`,
        payload
      );
    }

    try {
      const signedMessage = Buffer.concat([
        Buffer.from(LICENSE_SIGN_DOMAIN, 'utf8'),
        Buffer.from(envelope.payloadB64, 'utf8'),
      ]);
      const signature = Buffer.from(envelope.sigB64, 'base64url');
      if (signature.length !== 64) {
        return makeFailure('invalid_signature', 'Некорректная длина подписи Ed25519', payload);
      }
      const verified = crypto.verify(null, signedMessage, pem, signature);
      if (!verified) {
        return makeFailure('invalid_signature', 'Подпись лицензии Ed25519 недействительна', payload);
      }
    } catch {
      return makeFailure('invalid_signature', 'Ошибка проверки криптографической подписи', payload);
    }

    // 2. Clock rollback & expiration check (offline-safe monotonic clock watermark)
    const nowMs = Date.now();
    const lastSeenMs = this.getLastSeenClockMs ? this.getLastSeenClockMs() : 0;
    if (lastSeenMs > 0 && nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < lastSeenMs) {
      return makeFailure(
        'clock_tampered',
        'Обнаружен откат системных часов. Проверьте дату и время на ПК.',
        payload
      );
    }

    if (payload.expiresAt !== null) {
      const expiresMs = Date.parse(payload.expiresAt);
      const effectiveNow = Math.max(nowMs, lastSeenMs);
      if (Number.isNaN(expiresMs) || effectiveNow > expiresMs) {
        return makeFailure(
          'expired',
          `Срок действия лицензии истёк (${payload.expiresAt})`,
          payload
        );
      }
    }

    // 3. Weighted HWID match (allows minor hardware changes within configured threshold)
    let hwidMatch = null;
    if (payload.hwid !== null) {
      const snapshot = await this.hwidProvider.getSnapshot();
      hwidMatch = this.hwidProvider.match(payload.hwid, snapshot);
      if (!hwidMatch.matched) {
        return {
          ...makeFailure(
            'hwid_mismatch',
            'Лицензия привязана к другому ПК. Выполните перенос лицензии.',
            payload
          ),
          hwidMatch,
        };
      }
    }

    if (this.setLastSeenClockMs && nowMs > lastSeenMs) {
      this.setLastSeenClockMs(nowMs);
    }

    const result: LicenseVerificationResult = {
      publicInfo: {
        status: 'valid',
        isValid: true,
        isMvpStub: false,
        licenseId: payload.licenseId,
        customerName: payload.customerName,
        plan: payload.plan,
        modules: [...payload.modules],
        maxControllers: payload.maxControllers,
        expiresAt: payload.expiresAt,
        watermarkId: payload.watermarkId,
      },
      payload,
      hwidMatch,
      verifiedAtMs: nowMs,
    };

    return result;
  }

  public hasModule(moduleId: LicenseModuleId): boolean {
    if (!this.cached || !this.cached.publicInfo.isValid) {
      return false;
    }
    return this.cached.publicInfo.modules.includes(moduleId);
  }

  public getCachedResult(): LicenseVerificationResult | null {
    return this.cached;
  }
}
