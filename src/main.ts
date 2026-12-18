import './style.css';
import { getDesktopBridge } from './desktop/bridge';
import { SprayEngine } from './engine/SprayEngine';
import { DEFAULT_TEXT_PHRASE, GRAFFITI_PALETTE, ToolType } from './engine/types';
import { InputManager } from './input/InputManager';
import { createDefaultImuConfig } from './input/types';
import { HudController } from './ui/HudController';

const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'checkbox',
  'radio',
  'color',
  'button',
  'submit',
  'reset',
  'file',
  'image',
  'hidden',
]);

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === 'TEXTAREA') return true;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((target.type || 'text').toLowerCase());
  }
  return false;
}

function bootstrap(): void {
  const stage = document.getElementById('canvas-stage') as HTMLElement;
  const wallCanvas = document.getElementById('wall-canvas') as HTMLCanvasElement;
  const paintCanvas = document.getElementById('paint-canvas') as HTMLCanvasElement;
  const overlayCanvas = document.getElementById('overlay-canvas') as HTMLCanvasElement;
  const hudRoot = document.getElementById('hud-root') as HTMLElement;
  const restorePill = document.getElementById('hud-restore-pill') as HTMLElement;
  const toastContainer = document.getElementById('toast-container') as HTMLElement;

  const desktop = getDesktopBridge();
  let isKiosk = false;
  let kioskOnStart = false;
  let exportDir = '';
  let pngCount = 0;
  let isSavingPng = false;

  let hud!: HudController;

  const engine = new SprayEngine(wallCanvas, paintCanvas, overlayCanvas, {
    onHistoryChange: (canUndo, canRedo, undoCount) => {
      hud?.syncHistory(canUndo, canRedo, undoCount);
    },
  });

  const defaultWsUrl = 'ws://localhost:8765';

  const inputManager = new InputManager(
    stage,
    {
      onStateChange: (state) => {
        if (state.isSpraying) {
          hud?.disarmClear();
        }
        engine.pushInput(state);
      },
      onActiveSourceChange: (source, reason) => {
        hud?.syncActiveSource(source);
        if (reason) {
          hud?.showToast(reason, source === 'controller' ? 'cyan' : 'warn');
        }
      },
      onWheel: ({ deltaY, shiftKey }) => {
        if (deltaY === 0) return;
        const direction = deltaY < 0 ? 1 : -1;
        const current = engine.getSettings();
        if (shiftKey) {
          const nextDensity = Math.min(1, Math.max(0.1, current.density + direction * 0.05));
          engine.updateSettings({ density: nextDensity });
        } else {
          const step = current.size >= 40 ? 4 : 2;
          const nextSize = Math.min(120, Math.max(4, current.size + direction * step));
          engine.updateSettings({ size: nextSize });
        }
        hud?.syncBrushSettings(engine.getSettings());
      },
      onRemoteCalibrate: () => {
        engine.triggerCalibrationPulse();
        hud?.showToast('Центр откалиброван контроллером', 'cyan');
      },
    },
    defaultWsUrl
  );

  const syncDesktopStateToHud = () => {
    hud.syncDesktopInfo({
      isDesktop: Boolean(desktop),
      exportDir,
      pngCount,
      isKiosk,
      kioskOnStart,
    });
  };

  const refreshDesktopInfo = () => {
    if (!desktop) return;
    desktop
      .getInfo()
      .then((info) => {
        exportDir = info.exportDir;
        pngCount = info.pngCount;
        isKiosk = info.isKiosk;
        kioskOnStart = info.kioskOnStart;
        syncDesktopStateToHud();
      })
      .catch(() => {});
  };

  const toggleKioskOrFullscreen = async () => {
    if (desktop) {
      try {
        const state = await desktop.setKiosk(!isKiosk);
        isKiosk = state.isKiosk;
        syncDesktopStateToHud();
        hud.showToast(isKiosk ? 'Киоск-режим включён (F11 для выхода)' : 'Оконный режим', 'cyan');
      } catch {
        syncDesktopStateToHud();
        hud.showToast('Не удалось переключить киоск-режим', 'warn');
      }
      return;
    }

    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      await document.exitFullscreen?.().catch(() => {});
    }
    isKiosk = Boolean(document.fullscreenElement);
    syncDesktopStateToHud();
  };

  const syncViewport = () => {
    engine.resize(window.innerWidth, window.innerHeight, true);
    const { width, height } = engine.getViewportSize();
    inputManager.setViewportSize(width, height);
  };

  hud = new HudController(
    hudRoot,
    restorePill,
    toastContainer,
    engine.getSettings(),
    inputManager.getImuConfig(),
    {
      onToolChange: (tool) => {
        engine.updateSettings({ tool });
        hud.syncBrushSettings(engine.getSettings());
      },
      onColorChange: (color) => {
        engine.updateSettings({ color });
        hud.syncBrushSettings(engine.getSettings());
      },
      onSizeChange: (size) => {
        engine.updateSettings({ size });
        hud.syncBrushSettings(engine.getSettings());
      },
      onDensityChange: (density) => {
        engine.updateSettings({ density });
        hud.syncBrushSettings(engine.getSettings());
      },
      onTextPhraseChange: (textPhrase) => {
        engine.updateSettings({ textPhrase });
      },
      onStampChange: (stampType) => {
        engine.updateSettings({ stampType });
        hud.syncBrushSettings(engine.getSettings());
      },
      onUndo: () => {
        if (engine.undo()) {
          hud.showToast('Отменено');
        }
      },
      onRedo: () => {
        if (engine.redo()) {
          hud.showToast('Повторено');
        }
      },
      onClear: () => {
        engine.clearCanvas();
        hud.showToast('Холст очищен (можно вернуть через «Отмена»)', 'warn');
      },
      onSavePng: async () => {
        if (isSavingPng) return;
        isSavingPng = true;
        try {
          const result = await engine.exportPng();
          if (result.savedToDisk) {
            if (result.exportDir) exportDir = result.exportDir;
            if (typeof result.pngCount === 'number') pngCount = result.pngCount;
            syncDesktopStateToHud();
            hud.showToast(
              `Сохранено: ${result.filename} (${result.exportDir || exportDir})`,
              'cyan',
              desktop
                ? {
                    label: 'Показать',
                    onClick: () => {
                      desktop.showInFolder(result.fullPath).catch(() => {
                        hud.showToast('Не удалось открыть папку', 'warn');
                      });
                    },
                  }
                : undefined
            );
          } else {
            hud.showToast(`Скачан файл: ${result.filename}`, 'cyan');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Не удалось сохранить PNG';
          hud.showToast(msg, 'warn');
        } finally {
          isSavingPng = false;
        }
      },
      onCalibrateCenter: () => {
        const isLive = inputManager.calibrateCenter();
        if (isLive) {
          engine.triggerCalibrationPulse();
          hud.showToast('Центр / ноль IMU откалиброван', 'cyan');
        } else {
          hud.showToast('Нулевая точка сброшена (контроллер не подключён)');
        }
      },
      onImuConfigChange: (patch) => {
        inputManager.updateImuConfig(patch);
      },
      onPickExportDir: async () => {
        if (!desktop) return;
        try {
          const res = await desktop.pickExportDir();
          if (res.error) {
            hud.showToast(res.error, 'warn');
            return;
          }
          if (!res.canceled) {
            exportDir = res.exportDir;
            pngCount = res.pngCount;
            syncDesktopStateToHud();
            hud.showToast(`Папка сохранения: ${exportDir}`, 'cyan');
          }
        } catch {
          hud.showToast('Не удалось выбрать папку', 'warn');
        }
      },
      onOpenExportDir: async () => {
        if (!desktop) return;
        try {
          const res = await desktop.openExportDir();
          if (res.error) {
            hud.showToast(`Не удалось открыть папку: ${res.error}`, 'warn');
          }
        } catch {
          hud.showToast('Не удалось открыть папку', 'warn');
        }
      },
      onToggleKiosk: () => {
        void toggleKioskOrFullscreen();
      },
      onKioskOnStartToggle: async (enabled) => {
        if (!desktop) return;
        try {
          const res = await desktop.setKioskOnStart(enabled);
          kioskOnStart = res.kioskOnStart;
        } catch {
          hud.showToast('Не удалось сохранить настройку киоска', 'warn');
        } finally {
          syncDesktopStateToHud();
        }
      },
      onResetSettings: async () => {
        // 1. Reset brush & tool settings
        engine.updateSettings({
          tool: 'spray',
          color: GRAFFITI_PALETTE[1].hex,
          size: 36,
          density: 0.78,
          textPhrase: DEFAULT_TEXT_PHRASE,
          stampType: 'star',
        });
        hud.syncBrushSettings(engine.getSettings());

        // 2. Reset IMU calibration settings
        const defaultImu = createDefaultImuConfig();
        inputManager.updateImuConfig(defaultImu);
        inputManager.setAutoFallback(true);
        inputManager.setMode('auto');
        hud.syncImuConfig(inputManager.getImuConfig());
        hud.syncActiveSource(inputManager.getActiveSource());

        // 3. Reset persisted desktop settings (exportDir, kioskOnStart, kiosk state)
        if (desktop) {
          try {
            const info = await desktop.resetSettings();
            exportDir = info.exportDir;
            pngCount = info.pngCount;
            isKiosk = info.isKiosk;
            kioskOnStart = info.kioskOnStart;
          } catch {
            hud.showToast('Часть системных настроек не удалось сбросить', 'warn');
          }
          syncDesktopStateToHud();
        } else if (document.fullscreenElement) {
          await document.exitFullscreen?.().catch(() => {});
          isKiosk = Boolean(document.fullscreenElement);
          syncDesktopStateToHud();
        }

        hud.showToast('Настройки сброшены по умолчанию', 'cyan');
      },
      onQuitApp: async () => {
        if (desktop) {
          try {
            await desktop.quit();
          } catch {
            hud.showToast('Не удалось закрыть приложение', 'warn');
          }
        }
      },
      onOpenSettings: () => {
        refreshDesktopInfo();
      },
    }
  );

  // Sync initial viewport, input state, and desktop info
  const { width, height } = engine.getViewportSize();
  inputManager.setViewportSize(width, height);
  hud.syncActiveSource(inputManager.getActiveSource());
  syncDesktopStateToHud();

  if (desktop) {
    refreshDesktopInfo();

    desktop.onWindowState((state) => {
      isKiosk = state.isKiosk;
      exportDir = state.exportDir;
      pngCount = state.pngCount;
      syncDesktopStateToHud();
    });
  } else {
    document.addEventListener('fullscreenchange', () => {
      isKiosk = Boolean(document.fullscreenElement);
      syncDesktopStateToHud();
    });
  }

  engine.start();

  // Resize debounce
  let resizeTimer: number | null = null;
  window.addEventListener('resize', () => {
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(syncViewport, 90);
  });

  // Prevent accidental file/URL drag-and-drop navigation over the canvas
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  // Global keyboard shortcuts (matched via physical `e.code` so Russian/non-Latin layouts work)
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    const code = e.code;

    // Teacher / Settings Panel (Ctrl+Shift+T) works even when focused inside inputs
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && code === 'KeyT') {
      e.preventDefault();
      hud.toggleTeacherPanel();
      return;
    }

    // F11 Kiosk / Fullscreen toggle in browser mode (Electron main intercepts natively)
    if (e.key === 'F11' && !desktop && !e.repeat) {
      e.preventDefault();
      void toggleKioskOrFullscreen();
      return;
    }

    if (isEditableElement(e.target)) return;

    // Undo / Redo
    if ((e.ctrlKey || e.metaKey) && code === 'KeyZ') {
      e.preventDefault();
      hud.disarmClear();
      if (e.shiftKey) engine.redo();
      else engine.undo();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && code === 'KeyY') {
      e.preventDefault();
      hud.disarmClear();
      engine.redo();
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    // Toggle HUD visibility (H)
    if (code === 'KeyH' && !e.repeat) {
      e.preventDefault();
      hud.toggleHud();
      return;
    }

    // Center / zero calibration for external IMU controller (C)
    if (code === 'KeyC' && !e.repeat) {
      e.preventDefault();
      if (inputManager.getActiveSource() === 'controller') {
        inputManager.calibrateCenter();
        engine.triggerCalibrationPulse();
        hud.showToast('Центр / ноль IMU откалиброван', 'cyan');
      }
      return;
    }

    // Quick brush size adjustment ([ / ])
    if (code === 'BracketLeft' || code === 'BracketRight') {
      e.preventDefault();
      const delta = code === 'BracketRight' ? 4 : -4;
      const curr = engine.getSettings();
      engine.updateSettings({ size: Math.min(120, Math.max(4, curr.size + delta)) });
      hud.syncBrushSettings(engine.getSettings());
      return;
    }

    // Tool shortcuts 1..7 and E for eraser
    const toolMap: Record<string, ToolType> = {
      Digit1: 'spray',
      Digit2: 'ribbon',
      Digit3: 'diffuse',
      Digit4: 'pencil',
      Digit5: 'text',
      Digit6: 'stamp',
      Digit7: 'eraser',
      KeyE: 'eraser',
    };
    const nextTool = toolMap[code];
    if (nextTool) {
      e.preventDefault();
      hud.disarmClear();
      engine.updateSettings({ tool: nextTool });
      hud.syncBrushSettings(engine.getSettings());
    }
  });
}

bootstrap();
