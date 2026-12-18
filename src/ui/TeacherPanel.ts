import { ImuConfig } from '../input/types';
import { ICONS } from './icons';

export interface TeacherPanelCallbacks {
  onCalibrateCenter: () => void;
  onConfigChange: (patch: Partial<ImuConfig>) => void;
  onPickExportDir: () => void;
  onOpenExportDir: () => void;
  onToggleKiosk: () => void;
  onKioskOnStartToggle: (enabled: boolean) => void;
  onResetSettings: () => void;
  onQuitApp: () => void;
  onClose: () => void;
}

/**
 * Teacher / Settings Drawer (Ctrl+Shift+T or top-right settings icon).
 * Consolidates kiosk lock, local PNG export folder, controller calibration,
 * and settings reset.
 */
export class TeacherPanel {
  private root: HTMLElement;
  private callbacks: TeacherPanelCallbacks;
  private open = false;
  private isDesktop = false;

  private kioskBtn!: HTMLButtonElement;
  private kioskStartCheck!: HTMLInputElement;
  private desktopOnlyEls: HTMLElement[] = [];
  private exportPathEl!: HTMLDivElement;
  private exportCountEl!: HTMLDivElement;

  private sensXInput!: HTMLInputElement;
  private sensXVal!: HTMLSpanElement;
  private sensYInput!: HTMLInputElement;
  private sensYVal!: HTMLSpanElement;
  private deadzoneInput!: HTMLInputElement;
  private deadzoneVal!: HTMLSpanElement;
  private smoothInput!: HTMLInputElement;
  private smoothVal!: HTMLSpanElement;
  private invertXInput!: HTMLInputElement;
  private invertYInput!: HTMLInputElement;
  private resetBtn!: HTMLButtonElement;
  private resetLabelEl!: HTMLSpanElement;
  private resetArmed = false;
  private resetArmTimer: number | null = null;

  constructor(
    container: HTMLElement,
    initialConfig: ImuConfig,
    callbacks: TeacherPanelCallbacks
  ) {
    this.callbacks = callbacks;
    this.root = document.createElement('aside');
    this.root.className = 'teacher-panel glass-panel hidden';
    this.buildDom(initialConfig);
    container.appendChild(this.root);
  }

  public isOpen(): boolean {
    return this.open;
  }

  public setOpen(open: boolean): void {
    this.open = open;
    this.root.classList.toggle('hidden', !open);
    if (!open) {
      this.disarmReset();
    }
  }

  public toggle(): boolean {
    this.setOpen(!this.open);
    return this.open;
  }

  public syncImuConfig(cfg: ImuConfig): void {
    this.sensXInput.value = String(cfg.sensX);
    this.sensXVal.textContent = `${cfg.sensX.toFixed(2)}×`;
    this.sensYInput.value = String(cfg.sensY);
    this.sensYVal.textContent = `${cfg.sensY.toFixed(2)}×`;
    this.deadzoneInput.value = String(cfg.deadzone);
    this.deadzoneVal.textContent = `${(cfg.deadzone * 100).toFixed(1)}%`;
    this.smoothInput.value = String(cfg.smoothing);
    this.smoothVal.textContent = `${Math.round(cfg.smoothing * 100)}%`;
    this.invertXInput.checked = cfg.invertX;
    this.invertYInput.checked = cfg.invertY;
  }

  public syncDesktopInfo(info: {
    isDesktop: boolean;
    exportDir: string;
    pngCount?: number;
    isKiosk: boolean;
    kioskOnStart: boolean;
  }): void {
    this.isDesktop = info.isDesktop;
    const displayPath = info.isDesktop
      ? info.exportDir || 'Определение папки…'
      : 'Загрузки браузера (веб-режим)';
    this.exportPathEl.textContent = displayPath;
    this.exportPathEl.title = displayPath;

    if (info.isDesktop && typeof info.pngCount === 'number') {
      this.exportCountEl.textContent = `Снимков PNG в папке: ${info.pngCount}`;
    } else {
      this.exportCountEl.textContent = '';
    }

    this.kioskBtn.classList.toggle('active', info.isKiosk);
    this.kioskBtn.querySelector('.kiosk-label')!.textContent = info.isKiosk
      ? 'Выйти из киоск-режима (F11)'
      : 'Включить киоск-режим (F11)';

    this.kioskStartCheck.checked = info.kioskOnStart;

    for (const el of this.desktopOnlyEls) {
      el.classList.toggle('hidden', !info.isDesktop);
    }
  }

  private buildDom(cfg: ImuConfig): void {
    this.root.innerHTML = `
      <div class="teacher-header">
        <div class="teacher-title">
          <span class="icon-inline">${ICONS.settings}</span>
          <span>Настройки</span>
          <kbd class="shortcut-tag">Ctrl+Shift+T</kbd>
        </div>
        <button type="button" class="icon-btn compact" data-action="close" title="Закрыть">✕</button>
      </div>

      <div class="teacher-scroll">
        <!-- Section 1: Kiosk & Screen -->
        <section class="settings-card">
          <div class="card-heading">Экран и киоск-режим</div>
          <button type="button" class="hud-btn full-btn" data-action="kiosk">
            <span class="icon-inline">${ICONS.kiosk}</span>
            <span class="kiosk-label">Включить киоск-режим (F11)</span>
          </button>
          <label class="checkbox-label desktop-only">
            <input type="checkbox" data-check="kiosk-start" />
            <span>Открывать сразу в киоск-режиме</span>
          </label>
          <button type="button" class="hud-btn full-btn danger-soft desktop-only" data-action="quit">
            <span class="icon-inline">${ICONS.power}</span>
            <span>Закрыть приложение</span>
          </button>
        </section>

        <!-- Section 2: Local Offline Export Folder -->
        <section class="settings-card">
          <div class="card-heading">Сохранить в</div>
          <div class="export-path mono" data-el="export-path">Загрузки браузера</div>
          <div class="export-meta desktop-only" data-el="export-count"></div>
          <div class="btn-row-2 desktop-only">
            <button type="button" class="hud-btn small outline" data-action="pick-dir">
              <span class="icon-inline">${ICONS.folder}</span>
              <span>Выбрать папку…</span>
            </button>
            <button type="button" class="hud-btn small outline" data-action="open-dir">
              <span>Открыть папку</span>
            </button>
          </div>
        </section>

        <!-- Section 3: Controller Calibration -->
        <section class="settings-card">
          <div class="card-heading">Калибровка</div>

          <button type="button" class="hud-btn full-btn calibrate-btn" data-action="calibrate" title="Сбросить центр и дрейф IMU (C)">
            <span class="icon-inline">${ICONS.calibrate}</span>
            <span>Калибровка центра (C)</span>
          </button>

          <div class="imu-section sliders">
            <div class="slider-row">
              <div class="slider-head">
                <span>Чувствительность X</span>
                <span class="mono val" data-val="sensX">${cfg.sensX.toFixed(2)}×</span>
              </div>
              <input type="range" min="0.2" max="4.0" step="0.05" value="${cfg.sensX}" data-slider="sensX" />
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Чувствительность Y</span>
                <span class="mono val" data-val="sensY">${cfg.sensY.toFixed(2)}×</span>
              </div>
              <input type="range" min="0.2" max="4.0" step="0.05" value="${cfg.sensY}" data-slider="sensY" />
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Мёртвая зона (deadzone)</span>
                <span class="mono val" data-val="deadzone">${(cfg.deadzone * 100).toFixed(1)}%</span>
              </div>
              <input type="range" min="0" max="0.03" step="0.001" value="${cfg.deadzone}" data-slider="deadzone" />
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Сглаживание (EMA)</span>
                <span class="mono val" data-val="smoothing">${Math.round(cfg.smoothing * 100)}%</span>
              </div>
              <input type="range" min="0" max="0.92" step="0.02" value="${cfg.smoothing}" data-slider="smoothing" />
            </div>

            <div class="toggle-row">
              <label class="checkbox-label">
                <input type="checkbox" data-check="invertX" ${cfg.invertX ? 'checked' : ''} />
                <span>Инверсия X</span>
              </label>
              <label class="checkbox-label">
                <input type="checkbox" data-check="invertY" ${cfg.invertY ? 'checked' : ''} />
                <span>Инверсия Y</span>
              </label>
            </div>
          </div>
        </section>

        <!-- Section 4: Reset Settings -->
        <section class="settings-card">
          <button type="button" class="hud-btn full-btn outline clear-guard-btn" data-action="reset-settings" title="Вернуть настройки кистей, калибровки и папки к значениям по умолчанию">
            <span class="icon-inline">${ICONS.reset}</span>
            <span class="reset-label">Сбросить настройки</span>
          </button>
        </section>
      </div>
    `;

    this.kioskBtn = this.root.querySelector('[data-action="kiosk"]') as HTMLButtonElement;
    this.kioskStartCheck = this.root.querySelector('[data-check="kiosk-start"]') as HTMLInputElement;
    this.exportPathEl = this.root.querySelector('[data-el="export-path"]') as HTMLDivElement;
    this.exportCountEl = this.root.querySelector('[data-el="export-count"]') as HTMLDivElement;
    this.desktopOnlyEls = Array.from(this.root.querySelectorAll<HTMLElement>('.desktop-only'));

    this.sensXInput = this.root.querySelector('[data-slider="sensX"]') as HTMLInputElement;
    this.sensXVal = this.root.querySelector('[data-val="sensX"]') as HTMLSpanElement;
    this.sensYInput = this.root.querySelector('[data-slider="sensY"]') as HTMLInputElement;
    this.sensYVal = this.root.querySelector('[data-val="sensY"]') as HTMLSpanElement;
    this.deadzoneInput = this.root.querySelector('[data-slider="deadzone"]') as HTMLInputElement;
    this.deadzoneVal = this.root.querySelector('[data-val="deadzone"]') as HTMLSpanElement;
    this.smoothInput = this.root.querySelector('[data-slider="smoothing"]') as HTMLInputElement;
    this.smoothVal = this.root.querySelector('[data-val="smoothing"]') as HTMLSpanElement;
    this.invertXInput = this.root.querySelector('[data-check="invertX"]') as HTMLInputElement;
    this.invertYInput = this.root.querySelector('[data-check="invertY"]') as HTMLInputElement;
    this.resetBtn = this.root.querySelector('[data-action="reset-settings"]') as HTMLButtonElement;
    this.resetLabelEl = this.resetBtn.querySelector('.reset-label') as HTMLSpanElement;

    this.root.querySelector('[data-action="close"]')?.addEventListener('click', () => {
      this.setOpen(false);
      this.callbacks.onClose();
    });

    this.kioskBtn.addEventListener('click', () => {
      this.disarmReset();
      this.callbacks.onToggleKiosk();
    });
    this.kioskStartCheck.addEventListener('change', () => {
      this.disarmReset();
      if (this.isDesktop) this.callbacks.onKioskOnStartToggle(this.kioskStartCheck.checked);
    });
    this.root.querySelector('[data-action="quit"]')?.addEventListener('click', () => {
      this.disarmReset();
      this.callbacks.onQuitApp();
    });
    this.root.querySelector('[data-action="pick-dir"]')?.addEventListener('click', () => {
      this.disarmReset();
      this.callbacks.onPickExportDir();
    });
    this.root.querySelector('[data-action="open-dir"]')?.addEventListener('click', () => {
      this.disarmReset();
      this.callbacks.onOpenExportDir();
    });

    this.root.querySelector('[data-action="calibrate"]')?.addEventListener('click', () => {
      this.disarmReset();
      this.callbacks.onCalibrateCenter();
    });

    this.sensXInput.addEventListener('input', () => {
      const val = parseFloat(this.sensXInput.value);
      this.sensXVal.textContent = `${val.toFixed(2)}×`;
      this.callbacks.onConfigChange({ sensX: val });
    });
    this.sensYInput.addEventListener('input', () => {
      const val = parseFloat(this.sensYInput.value);
      this.sensYVal.textContent = `${val.toFixed(2)}×`;
      this.callbacks.onConfigChange({ sensY: val });
    });
    this.deadzoneInput.addEventListener('input', () => {
      const val = parseFloat(this.deadzoneInput.value);
      this.deadzoneVal.textContent = `${(val * 100).toFixed(1)}%`;
      this.callbacks.onConfigChange({ deadzone: val });
    });
    this.smoothInput.addEventListener('input', () => {
      const val = parseFloat(this.smoothInput.value);
      this.smoothVal.textContent = `${Math.round(val * 100)}%`;
      this.callbacks.onConfigChange({ smoothing: val });
    });
    this.invertXInput.addEventListener('change', () => {
      this.callbacks.onConfigChange({ invertX: this.invertXInput.checked });
    });
    this.invertYInput.addEventListener('change', () => {
      this.callbacks.onConfigChange({ invertY: this.invertYInput.checked });
    });

    this.resetBtn.addEventListener('click', () => {
      if (!this.resetArmed) {
        this.resetArmed = true;
        this.resetBtn.classList.add('armed');
        this.resetLabelEl.textContent = 'Подтвердить сброс?';
        this.resetArmTimer = window.setTimeout(() => this.disarmReset(), 3500);
        return;
      }
      this.disarmReset();
      this.callbacks.onResetSettings();
    });

    for (const el of this.desktopOnlyEls) {
      el.classList.add('hidden');
    }
  }

  public disarmReset(): void {
    this.resetArmed = false;
    if (this.resetArmTimer !== null) {
      window.clearTimeout(this.resetArmTimer);
      this.resetArmTimer = null;
    }
    if (this.resetBtn && this.resetLabelEl) {
      this.resetBtn.classList.remove('armed');
      this.resetLabelEl.textContent = 'Сбросить настройки';
    }
  }
}
