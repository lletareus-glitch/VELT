import {
  BrushSettings,
  GRAFFITI_PALETTE,
  StampType,
  ToolType,
} from '../engine/types';
import { ImuConfig, InputSource } from '../input/types';
import { ICONS } from './icons';
import { TeacherPanel } from './TeacherPanel';

export interface HudCallbacks {
  onToolChange: (tool: ToolType) => void;
  onColorChange: (color: string) => void;
  onSizeChange: (size: number) => void;
  onDensityChange: (density: number) => void;
  onTextPhraseChange: (phrase: string) => void;
  onStampChange: (stamp: StampType) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
  onSavePng: () => void;
  onCalibrateCenter: () => void;
  onImuConfigChange: (patch: Partial<ImuConfig>) => void;
  onPickExportDir: () => void;
  onOpenExportDir: () => void;
  onToggleKiosk: () => void;
  onKioskOnStartToggle: (enabled: boolean) => void;
  onResetSettings: () => void;
  onQuitApp: () => void;
  onOpenSettings?: () => void;
}

const TOOL_LIST: { id: ToolType; label: string; key: string; icon: string }[] = [
  { id: 'spray', label: 'SPRAY', key: '1', icon: ICONS.spray },
  { id: 'ribbon', label: 'RIBBON', key: '2', icon: ICONS.ribbon },
  { id: 'diffuse', label: 'DIFFUSE', key: '3', icon: ICONS.diffuse },
  { id: 'pencil', label: 'PENCIL', key: '4', icon: ICONS.pencil },
  { id: 'text', label: 'TEXT', key: '5', icon: ICONS.text },
  { id: 'stamp', label: 'STAMP', key: '6', icon: ICONS.stamp },
  { id: 'eraser', label: 'ЛАСТИК', key: 'E', icon: ICONS.eraser },
];

const STAMP_OPTIONS: { id: StampType; label: string; glyph: string }[] = [
  { id: 'star', label: 'Звезда', glyph: '★' },
  { id: 'bolt', label: 'Молния', glyph: '⚡' },
  { id: 'crown', label: 'Корона', glyph: '♛' },
  { id: 'heart', label: 'Сердце', glyph: '♥' },
  { id: 'arrow', label: 'Стрелка', glyph: '➜' },
  { id: 'splatter', label: 'Брызги', glyph: '✳' },
];

const TEXT_PRESETS = [
  'Your next big idea is already here.',
  'Идея дня · Твори свободно',
  'VELT',
];

export class HudController {
  private root: HTMLElement;
  private restorePill: HTMLElement;
  private toastContainer: HTMLElement;
  private callbacks: HudCallbacks;
  private teacherPanel: TeacherPanel;
  private hudVisible = true;

  // Dynamic elements
  private toolButtons = new Map<ToolType, HTMLButtonElement>();
  private swatchButtons = new Map<string, HTMLButtonElement>();
  private customColorInput!: HTMLInputElement;
  private sizeSlider!: HTMLInputElement;
  private sizeValEl!: HTMLSpanElement;
  private sizeDotEl!: HTMLSpanElement;
  private densitySlider!: HTMLInputElement;
  private densityValEl!: HTMLSpanElement;
  private contextBar!: HTMLDivElement;

  private undoBtn!: HTMLButtonElement;
  private undoBadge!: HTMLSpanElement;
  private redoBtn!: HTMLButtonElement;
  private clearBtn!: HTMLButtonElement;
  private clearLabelEl!: HTMLSpanElement;
  private clearArmed = false;
  private clearArmTimer: number | null = null;

  private quickCalibrateBtn!: HTMLButtonElement;
  private calibrateSepEl!: HTMLDivElement;
  private kioskTopBtn!: HTMLButtonElement;
  private teacherBtn!: HTMLButtonElement;

  private currentSettings: BrushSettings;
  private renderedContextTool: ToolType | null = null;

  constructor(
    root: HTMLElement,
    restorePill: HTMLElement,
    toastContainer: HTMLElement,
    initialSettings: BrushSettings,
    initialImuConfig: ImuConfig,
    callbacks: HudCallbacks
  ) {
    this.root = root;
    this.restorePill = restorePill;
    this.toastContainer = toastContainer;
    this.currentSettings = { ...initialSettings };
    this.callbacks = callbacks;

    this.buildTopBar();
    this.buildLeftToolRail();
    this.buildBottomDock();

    this.teacherPanel = new TeacherPanel(this.root, initialImuConfig, {
      onCalibrateCenter: () => this.callbacks.onCalibrateCenter(),
      onConfigChange: (patch) => this.callbacks.onImuConfigChange(patch),
      onPickExportDir: () => this.callbacks.onPickExportDir(),
      onOpenExportDir: () => this.callbacks.onOpenExportDir(),
      onToggleKiosk: () => this.callbacks.onToggleKiosk(),
      onKioskOnStartToggle: (enabled) => this.callbacks.onKioskOnStartToggle(enabled),
      onResetSettings: () => this.callbacks.onResetSettings(),
      onQuitApp: () => this.callbacks.onQuitApp(),
      onClose: () => this.teacherBtn.classList.remove('active'),
    });

    this.restorePill.addEventListener('click', () => this.setHudVisible(true));
    this.syncBrushSettings(this.currentSettings);
  }

  public isHudVisible(): boolean {
    return this.hudVisible;
  }

  public setHudVisible(visible: boolean): void {
    this.hudVisible = visible;
    this.root.classList.toggle('hud-hidden', !visible);
    this.root.inert = !visible;
    this.restorePill.classList.toggle('hidden', visible);
    if (!visible) {
      this.disarmClear();
      this.teacherPanel.disarmReset();
      if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }
  }

  public toggleHud(): void {
    this.setHudVisible(!this.hudVisible);
  }

  public toggleTeacherPanel(): void {
    this.disarmClear();
    const wasHidden = !this.hudVisible;
    if (wasHidden) {
      this.setHudVisible(true);
      this.teacherPanel.setOpen(true);
      this.teacherBtn.classList.add('active');
      this.callbacks.onOpenSettings?.();
      return;
    }
    const opened = this.teacherPanel.toggle();
    this.teacherBtn.classList.toggle('active', opened);
    if (opened) {
      this.callbacks.onOpenSettings?.();
    }
  }

  public syncDesktopInfo(info: {
    isDesktop: boolean;
    exportDir: string;
    pngCount?: number;
    isKiosk: boolean;
    kioskOnStart: boolean;
  }): void {
    this.kioskTopBtn.classList.toggle('active', info.isKiosk);
    this.teacherPanel.syncDesktopInfo(info);
  }

  public syncBrushSettings(settings: BrushSettings): void {
    this.currentSettings = { ...settings };

    for (const [id, btn] of this.toolButtons) {
      btn.classList.toggle('active', id === settings.tool);
    }

    const lowerColor = settings.color.toLowerCase();
    for (const [hex, btn] of this.swatchButtons) {
      btn.classList.toggle('active', hex === lowerColor);
    }
    this.customColorInput.value = settings.color;
    document.documentElement.style.setProperty('--active-paint', settings.color);

    this.sizeSlider.value = String(Math.round(settings.size));
    this.sizeValEl.textContent = `${Math.round(settings.size)}px`;
    const dotPx = Math.max(7, Math.min(22, Math.round(settings.size * 0.24)));
    this.sizeDotEl.style.width = `${dotPx}px`;
    this.sizeDotEl.style.height = `${dotPx}px`;
    this.sizeDotEl.style.background = settings.color;

    const densityPct = Math.round(settings.density * 100);
    this.densitySlider.value = String(densityPct);
    this.densityValEl.textContent = `${densityPct}%`;

    this.renderContextBar();
  }

  public syncHistory(canUndo: boolean, canRedo: boolean, undoCount: number): void {
    this.undoBtn.disabled = !canUndo;
    this.redoBtn.disabled = !canRedo;
    this.undoBadge.textContent = undoCount > 0 ? String(undoCount) : '';
    this.undoBadge.classList.toggle('hidden', undoCount === 0);
  }

  public syncActiveSource(activeSource: InputSource): void {
    const showCal = activeSource === 'controller';
    this.quickCalibrateBtn.classList.toggle('hidden', !showCal);
    this.calibrateSepEl.classList.toggle('hidden', !showCal);
  }

  public syncImuConfig(cfg: ImuConfig): void {
    this.teacherPanel.syncImuConfig(cfg);
  }

  public showToast(
    message: string,
    accent: 'default' | 'cyan' | 'warn' = 'default',
    action?: { label: string; onClick: () => void }
  ): void {
    const el = document.createElement('div');
    el.className = `toast-item ${accent}${action ? ' interactive' : ''}`;

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    el.appendChild(textSpan);

    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        action.onClick();
        el.classList.remove('visible');
        window.setTimeout(() => el.remove(), 220);
      });
      el.appendChild(btn);
    }

    this.toastContainer.appendChild(el);

    requestAnimationFrame(() => el.classList.add('visible'));
    const duration = action ? 4800 : 2500;
    window.setTimeout(() => {
      el.classList.remove('visible');
      window.setTimeout(() => el.remove(), 260);
    }, duration);
  }

  public disarmClear(): void {
    this.clearArmed = false;
    if (this.clearArmTimer !== null) {
      window.clearTimeout(this.clearArmTimer);
      this.clearArmTimer = null;
    }
    this.clearBtn.classList.remove('armed');
    this.clearLabelEl.textContent = 'Очистить';
  }

  private handleClearClick(): void {
    if (!this.clearArmed) {
      this.clearArmed = true;
      this.clearBtn.classList.add('armed');
      this.clearLabelEl.textContent = 'Точно очистить?';
      this.clearArmTimer = window.setTimeout(() => this.disarmClear(), 3500);
      return;
    }

    this.disarmClear();
    this.callbacks.onClear();
  }

  private buildTopBar(): void {
    const bar = document.createElement('header');
    bar.className = 'top-bar';

    bar.innerHTML = `
      <div class="action-cluster glass-panel">
        <button type="button" class="hud-btn large icon-with-badge" data-action="undo" title="Отменить (Ctrl+Z)" disabled>
          <span class="icon-inline">${ICONS.undo}</span>
          <span class="btn-label">Отмена</span>
          <span class="count-badge hidden">0</span>
        </button>
        <button type="button" class="hud-btn large icon-only" data-action="redo" title="Повторить (Ctrl+Y)" disabled>
          <span class="icon-inline">${ICONS.redo}</span>
        </button>
        <div class="v-sep"></div>
        <button type="button" class="hud-btn large clear-guard-btn danger-hover" data-action="clear" title="Очистить холст (требуется подтверждение)">
          <span class="icon-inline">${ICONS.clear}</span>
          <span class="btn-label clear-label">Очистить</span>
        </button>
        <button type="button" class="hud-btn large primary" data-action="save" title="Сохранить рисунок в PNG">
          <span class="icon-inline">${ICONS.save}</span>
          <span class="btn-label">Сохранить PNG</span>
        </button>
      </div>

      <div class="input-cluster glass-panel">
        <button type="button" class="hud-btn large accent hidden" data-action="quick-calibrate" title="Калибровка центра IMU (C)">
          <span class="icon-inline">${ICONS.calibrate}</span>
          <span class="btn-label">Центр</span>
        </button>

        <div class="v-sep hidden" data-el="calibrate-sep"></div>

        <button type="button" class="hud-btn large icon-only" data-action="kiosk" title="Киоск / Полный экран (F11)">
          <span class="icon-inline">${ICONS.kiosk}</span>
        </button>
        <button type="button" class="hud-btn large icon-only" data-action="hide-hud" title="Скрыть панель (H)">
          <span class="icon-inline">${ICONS.eyeOff}</span>
        </button>
        <button type="button" class="hud-btn large icon-only" data-action="teacher" title="Режим преподавателя и настройки (Ctrl+Shift+T)">
          <span class="icon-inline">${ICONS.settings}</span>
        </button>
      </div>
    `;

    this.root.appendChild(bar);

    this.undoBtn = bar.querySelector('[data-action="undo"]') as HTMLButtonElement;
    this.undoBadge = bar.querySelector('.count-badge') as HTMLSpanElement;
    this.redoBtn = bar.querySelector('[data-action="redo"]') as HTMLButtonElement;
    this.clearBtn = bar.querySelector('[data-action="clear"]') as HTMLButtonElement;
    this.clearLabelEl = bar.querySelector('.clear-label') as HTMLSpanElement;

    this.quickCalibrateBtn = bar.querySelector('[data-action="quick-calibrate"]') as HTMLButtonElement;
    this.calibrateSepEl = bar.querySelector('[data-el="calibrate-sep"]') as HTMLDivElement;
    this.kioskTopBtn = bar.querySelector('[data-action="kiosk"]') as HTMLButtonElement;
    this.teacherBtn = bar.querySelector('[data-action="teacher"]') as HTMLButtonElement;

    this.undoBtn.addEventListener('click', () => {
      this.disarmClear();
      this.callbacks.onUndo();
    });
    this.redoBtn.addEventListener('click', () => {
      this.disarmClear();
      this.callbacks.onRedo();
    });
    this.clearBtn.addEventListener('click', () => this.handleClearClick());
    bar.querySelector('[data-action="save"]')?.addEventListener('click', () => {
      this.disarmClear();
      this.callbacks.onSavePng();
    });

    this.quickCalibrateBtn.addEventListener('click', () => this.callbacks.onCalibrateCenter());
    this.kioskTopBtn.addEventListener('click', () => this.callbacks.onToggleKiosk());
    bar.querySelector('[data-action="hide-hud"]')?.addEventListener('click', () =>
      this.setHudVisible(false)
    );
    this.teacherBtn.addEventListener('click', () => this.toggleTeacherPanel());
  }

  private buildLeftToolRail(): void {
    const railWrapper = document.createElement('aside');
    railWrapper.className = 'left-rail-wrapper';

    const rail = document.createElement('div');
    rail.className = 'tool-rail glass-panel';

    for (const tool of TOOL_LIST) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tool-btn';
      btn.dataset.tool = tool.id;
      btn.title = `${tool.label} (${tool.key})`;
      btn.innerHTML = `
        <span class="tool-icon">${tool.icon}</span>
        <span class="tool-label">${tool.label}</span>
        <span class="tool-key mono">${tool.key}</span>
      `;
      btn.addEventListener('click', () => {
        this.disarmClear();
        this.callbacks.onToolChange(tool.id);
      });
      rail.appendChild(btn);
      this.toolButtons.set(tool.id, btn);
    }

    this.contextBar = document.createElement('div');
    this.contextBar.className = 'tool-context-bar glass-panel hidden';

    railWrapper.appendChild(rail);
    railWrapper.appendChild(this.contextBar);
    this.root.appendChild(railWrapper);
  }

  private renderContextBar(): void {
    const tool = this.currentSettings.tool;

    if (this.renderedContextTool === tool) {
      if (tool === 'stamp') {
        this.contextBar.querySelectorAll<HTMLButtonElement>('[data-stamp]').forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.stamp === this.currentSettings.stampType);
        });
      } else if (tool === 'text') {
        const input = this.contextBar.querySelector('#text-phrase-input') as HTMLInputElement | null;
        if (input && input.value !== this.currentSettings.textPhrase) {
          input.value = this.currentSettings.textPhrase;
        }
      }
      return;
    }

    this.renderedContextTool = tool;
    this.contextBar.innerHTML = '';

    if (tool === 'text') {
      this.contextBar.classList.remove('hidden');
      this.contextBar.innerHTML = `
        <div class="text-tool-box">
          <label class="ctx-label" for="text-phrase-input">Фраза вдоль линии</label>
          <input
            id="text-phrase-input"
            class="hud-input"
            type="text"
            maxlength="120"
            placeholder="Введите подпись или лозунг..."
          />
          <div class="preset-chips">
            ${TEXT_PRESETS.map(
              (p, i) => `<button type="button" class="chip-btn" data-preset="${i}">${p.slice(0, 20)}${p.length > 20 ? '…' : ''}</button>`
            ).join('')}
          </div>
        </div>
      `;

      const input = this.contextBar.querySelector('#text-phrase-input') as HTMLInputElement;
      input.value = this.currentSettings.textPhrase;
      input.addEventListener('input', () => {
        this.currentSettings.textPhrase = input.value;
        this.callbacks.onTextPhraseChange(input.value);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault();
          input.blur();
        }
      });

      this.contextBar.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.preset);
          const phrase = TEXT_PRESETS[idx];
          if (!phrase) return;
          input.value = phrase;
          this.currentSettings.textPhrase = phrase;
          this.callbacks.onTextPhraseChange(phrase);
        });
      });
      return;
    }

    if (tool === 'stamp') {
      this.contextBar.classList.remove('hidden');
      this.contextBar.innerHTML = `
        <div class="stamp-picker">
          <span class="ctx-label">Трафареты</span>
          <div class="stamp-grid">
            ${STAMP_OPTIONS.map(
              (st) => `
                <button
                  type="button"
                  class="stamp-opt ${st.id === this.currentSettings.stampType ? 'active' : ''}"
                  data-stamp="${st.id}"
                  title="${st.label}"
                >
                  <span>${st.glyph}</span>
                </button>
              `
            ).join('')}
          </div>
        </div>
      `;

      this.contextBar.querySelectorAll<HTMLButtonElement>('[data-stamp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const stamp = btn.dataset.stamp as StampType;
          this.callbacks.onStampChange(stamp);
        });
      });
      return;
    }

    this.contextBar.classList.add('hidden');
  }

  private buildBottomDock(): void {
    const dock = document.createElement('footer');
    dock.className = 'bottom-dock glass-panel';

    const paletteWrap = document.createElement('div');
    paletteWrap.className = 'palette-row';

    for (const entry of GRAFFITI_PALETTE) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch-btn';
      btn.style.setProperty('--swatch', entry.hex);
      btn.title = entry.name;
      btn.setAttribute('aria-label', entry.name);
      btn.addEventListener('click', () => this.callbacks.onColorChange(entry.hex));
      paletteWrap.appendChild(btn);
      this.swatchButtons.set(entry.hex.toLowerCase(), btn);
    }

    const customLabel = document.createElement('label');
    customLabel.className = 'swatch-custom';
    customLabel.title = 'Свой цвет';
    customLabel.innerHTML = `<span>+</span>`;
    this.customColorInput = document.createElement('input');
    this.customColorInput.type = 'color';
    this.customColorInput.value = this.currentSettings.color;
    this.customColorInput.addEventListener('input', () => {
      this.callbacks.onColorChange(this.customColorInput.value);
    });
    customLabel.appendChild(this.customColorInput);
    paletteWrap.appendChild(customLabel);

    const controls = document.createElement('div');
    controls.className = 'dock-sliders';
    controls.innerHTML = `
      <div class="dock-slider-group" title="Размер кисти (Колёсико или [ / ])">
        <span class="size-dot-wrap"><span class="size-dot"></span></span>
        <span class="dock-label">Размер</span>
        <input type="range" class="dock-range" id="size-slider" min="4" max="120" step="1" value="${this.currentSettings.size}" />
        <span class="dock-val mono" id="size-val">${this.currentSettings.size}px</span>
      </div>

      <div class="v-sep"></div>

      <div class="dock-slider-group" title="Интенсивность / плотность (Shift + колёсико)">
        <span class="dock-label">Плотность</span>
        <input type="range" class="dock-range" id="density-slider" min="10" max="100" step="1" value="${Math.round(this.currentSettings.density * 100)}" />
        <span class="dock-val mono" id="density-val">${Math.round(this.currentSettings.density * 100)}%</span>
      </div>
    `;

    dock.appendChild(paletteWrap);
    dock.appendChild(controls);
    this.root.appendChild(dock);

    this.sizeSlider = controls.querySelector('#size-slider') as HTMLInputElement;
    this.sizeValEl = controls.querySelector('#size-val') as HTMLSpanElement;
    this.sizeDotEl = controls.querySelector('.size-dot') as HTMLSpanElement;
    this.densitySlider = controls.querySelector('#density-slider') as HTMLInputElement;
    this.densityValEl = controls.querySelector('#density-val') as HTMLSpanElement;

    this.sizeSlider.addEventListener('input', () => {
      this.callbacks.onSizeChange(Number(this.sizeSlider.value));
    });

    this.densitySlider.addEventListener('input', () => {
      this.callbacks.onDensityChange(Number(this.densitySlider.value) / 100);
    });
  }
}
