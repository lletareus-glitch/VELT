export interface DesktopInfo {
  isDesktop: boolean;
  platform: string;
  version: string;
  exportDir: string;
  pngCount: number;
  isKiosk: boolean;
  isFullScreen: boolean;
  kioskOnStart: boolean;
}

export interface DesktopWindowState {
  isKiosk: boolean;
  isFullScreen: boolean;
  exportDir: string;
  pngCount: number;
}

export interface DesktopSaveResult {
  fullPath: string;
  filename: string;
  exportDir: string;
  sizeBytes: number;
  pngCount: number;
}

// ==================== Sanitized Security IPC Types ====================

export type GuardRuntimeKind = 'mvp-ts-stub' | 'native-napi';
export type GuardMode = 'mvp' | 'strict';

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

export type IntegrityStatus =
  | 'ok'
  | 'stub_skipped'
  | 'mismatch'
  | 'manifest_missing'
  | 'invalid_signature';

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
  reason?: string;
}

export interface PublicSecurityState {
  runtime: GuardRuntimeKind;
  mode: GuardMode;
  activationCode: string;
  license: PublicLicenseInfo;
  integrityStatus: IntegrityStatus;
  checkedAtMs: number;
}

export interface ActivationCodeInfo {
  activationCode: string;
  hwidVersion: number;
  /** JSON containing only salted factor hashes (never raw hardware serials) */
  requestPayload: string;
}

export interface ImportLicenseResult {
  canceled: boolean;
  ok: boolean;
  state: PublicSecurityState | null;
  error?: string;
}

export interface IntegrityCheckResult {
  status: IntegrityStatus;
  checkedFiles: number;
  mismatchedFiles: string[];
  checkedAtMs: number;
}

export interface VeltSecurityBridge {
  /** Returns cached startup verification snapshot (no crypto on call). */
  getState(): Promise<PublicSecurityState | null>;
  /** Returns opaque activation code + salted HWID payload for offline activation/transfer. */
  getActivationCode(): Promise<ActivationCodeInfo>;
  /** Opens native picker for `.velt` file, verifies before persisting, returns updated state. */
  importLicense(): Promise<ImportLicenseResult>;
  /** O(1) check against cached verified license modules. */
  hasModule(moduleId: LicenseModuleId): Promise<boolean>;
  /** Returns cached result of asynchronous background integrity check. */
  getIntegrity(): Promise<IntegrityCheckResult>;
  onStateChange(callback: (state: PublicSecurityState) => void): () => void;
}

export interface VeltDesktopBridge {
  getInfo(): Promise<DesktopInfo>;
  savePng(base64Data: string, filename: string): Promise<DesktopSaveResult>;
  pickExportDir(): Promise<{ canceled: boolean; exportDir: string; pngCount: number; error?: string }>;
  openExportDir(): Promise<{ exportDir: string; error?: string }>;
  showInFolder(filePath?: string): Promise<{ ok: boolean }>;
  setKiosk(enabled: boolean): Promise<{ isKiosk: boolean; isFullScreen: boolean }>;
  setKioskOnStart(enabled: boolean): Promise<{ kioskOnStart: boolean }>;
  resetSettings(): Promise<DesktopInfo>;
  quit(): Promise<void>;
  onWindowState(callback: (state: DesktopWindowState) => void): () => void;
  security: VeltSecurityBridge;
}

declare global {
  interface Window {
    veltDesktop?: VeltDesktopBridge;
  }
}

export function getDesktopBridge(): VeltDesktopBridge | null {
  return window.veltDesktop ?? null;
}
