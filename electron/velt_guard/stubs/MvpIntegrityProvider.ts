import crypto from 'node:crypto';
import { IIntegrityProvider } from '../interfaces';
import {
  GuardMode,
  IntegrityCheckResult,
  UpdateVerifyRequest,
  UpdateVerifyResult,
} from '../types';

const UPDATE_SIGN_DOMAIN = 'VELT-UPDATE-V1\n';

export interface MvpIntegrityProviderOptions {
  mode: GuardMode;
  updatePublicKeyPem?: string;
}

/**
 * MVP stub + Ed25519 update signature verifier hook.
 * Always executed asynchronously off the rendering loop.
 */
export class MvpIntegrityProvider implements IIntegrityProvider {
  private readonly mode: GuardMode;
  private readonly updatePublicKeyPem?: string;

  constructor(options: MvpIntegrityProviderOptions) {
    this.mode = options.mode;
    this.updatePublicKeyPem = options.updatePublicKeyPem;
  }

  public async verifyAppIntegrity(_appRootDir: string): Promise<IntegrityCheckResult> {
    // MVP stub: in production, reads signed `integrity.manifest.json` (Ed25519)
    // and hashes critical files (`app.asar`, `dist-electron/velt_guard.cjs`, `velt_guard.node`).
    return {
      status: 'stub_skipped',
      checkedFiles: 0,
      mismatchedFiles: [],
      checkedAtMs: Date.now(),
    };
  }

  public async verifyUpdate(request: UpdateVerifyRequest): Promise<UpdateVerifyResult> {
    const actual = request.actualSha256Hex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(actual)) {
      return { ok: false, reason: 'Некорректная контрольная сумма SHA-256 файла обновления' };
    }

    // 1. Verify Ed25519 signature over manifest bytes BEFORE trusting any field inside it
    if (this.updatePublicKeyPem) {
      try {
        const sig = Buffer.from(request.signatureB64, 'base64url');
        if (sig.length !== 64) {
          return { ok: false, reason: 'Некорректная длина подписи Ed25519' };
        }
        const msg = Buffer.concat([
          Buffer.from(UPDATE_SIGN_DOMAIN, 'utf8'),
          Buffer.from(request.manifestBytes),
        ]);
        const valid = crypto.verify(null, msg, this.updatePublicKeyPem, sig);
        if (!valid) {
          return { ok: false, reason: 'Подпись манифеста обновления Ed25519 недействительна' };
        }
      } catch {
        return { ok: false, reason: 'Ошибка проверки подписи обновления' };
      }
    } else if (this.mode !== 'mvp') {
      return { ok: false, reason: 'Публичный ключ проверки обновлений не настроен' };
    }

    // 2. Extract authoritative sha256 strictly from the signed manifest itself
    let manifestSha256 = '';
    try {
      const parsed = JSON.parse(Buffer.from(request.manifestBytes).toString('utf8')) as Record<string, unknown>;
      if (typeof parsed?.sha256 === 'string') {
        manifestSha256 = parsed.sha256.trim().toLowerCase();
      }
    } catch {
      return { ok: false, reason: 'Повреждённый JSON манифеста обновления' };
    }

    if (!/^[0-9a-f]{64}$/.test(manifestSha256)) {
      return { ok: false, reason: 'В подписанном манифесте отсутствует корректный sha256' };
    }

    const expectedBuf = Buffer.from(manifestSha256, 'hex');
    const actualBuf = Buffer.from(actual, 'hex');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return { ok: false, reason: 'SHA-256 файла обновления не совпадает с подписанным манифестом' };
    }

    // Optional cross-check if caller also passed artifactSha256Hex
    if (request.artifactSha256Hex) {
      const callerExpected = request.artifactSha256Hex.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(callerExpected) || !crypto.timingSafeEqual(expectedBuf, Buffer.from(callerExpected, 'hex'))) {
        return { ok: false, reason: 'Переданный artifactSha256Hex не совпадает с подписанным манифестом' };
      }
    }

    return this.updatePublicKeyPem
      ? { ok: true }
      : { ok: true, reason: 'MVP stub: SHA-256 проверен (Ed25519 ключ обновлений не задан)' };
  }
}
