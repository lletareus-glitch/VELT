const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const SETTINGS_FILE = 'velt-settings.json';
const LICENSE_FILE = 'license.velt';
const DEV_URL = process.env.VITE_DEV_SERVER_URL || '';
const MAX_PNG_BASE64_LEN = 68 * 1024 * 1024; // ~50 MB decoded PNG cap
const MAX_LICENSE_FILE_BYTES = 64 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function loadGuardFactory() {
  const candidates = [
    path.join(__dirname, '..', 'dist-electron', 'velt_guard.cjs'),
    path.join(process.resourcesPath || '', 'bridge', 'velt_guard.cjs'),
  ].filter(Boolean);
  let lastErr = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      return require(candidate).createVeltGuard;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Не найден собранный модуль velt_guard.cjs. Выполните "npm run build:guard".${lastErr ? ` (${lastErr.message})` : ''}`
  );
}

/** @type {BrowserWindow | null} */
let mainWindow = null;

/** @type {any} */
let guard = null;
let cachedSecurityState = null;
let cachedIntegrityResult = {
  status: 'stub_skipped',
  checkedFiles: 0,
  mismatchedFiles: [],
  checkedAtMs: 0,
};

function getDefaultExportDir() {
  try {
    return path.join(app.getPath('documents'), 'VELT', 'Exports');
  } catch {
    try {
      return path.join(app.getPath('userData'), 'Exports');
    } catch {
      return path.join(process.cwd(), 'Exports');
    }
  }
}

function getSettingsPath() {
  return path.join(app.getPath('userData'), SETTINGS_FILE);
}

function getLicensePath() {
  return path.join(app.getPath('userData'), LICENSE_FILE);
}

function loadSettings() {
  const defaults = {
    exportDir: getDefaultExportDir(),
    kioskOnStart: false,
    wsUrl: 'ws://localhost:8765',
    autoFallback: true,
    lastSeenClockMs: 0,
  };
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      ...defaults,
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
    };
  } catch {
    return defaults;
  }
}

function saveSettings(next) {
  try {
    const dir = path.dirname(getSettingsPath());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getSettingsPath(), JSON.stringify(next, null, 2), 'utf-8');
  } catch (err) {
    console.error('[VELT] Failed to save settings:', err);
  }
}

let settings = loadSettings();

function countPngFiles(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    return entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.png')).length;
  } catch {
    return 0;
  }
}

function assertWritableDir(dir) {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true });
  // Real write probe (fs.accessSync W_OK can falsely succeed on read-only Windows NTFS folders)
  const probe = path.join(resolved, `.velt-write-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(probe, 'wx');
  try {
    fs.closeSync(fd);
  } finally {
    try {
      fs.unlinkSync(probe);
    } catch {
      // Ignore cleanup race
    }
  }
  return resolved;
}

function isPathInsideDir(parentDir, targetPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function ensureExportDir(targetDir) {
  const candidates = [
    targetDir,
    getDefaultExportDir(),
    path.join(app.getPath('userData'), 'Exports'),
    path.join(process.cwd(), 'Exports'),
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      return assertWritableDir(dir);
    } catch {
      // Try next writable fallback directory
    }
  }
  return path.resolve(targetDir || process.cwd());
}

function broadcastWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const exportDir = settings.exportDir || getDefaultExportDir();
  mainWindow.webContents.send('velt:window-state', {
    isKiosk: mainWindow.isKiosk(),
    isFullScreen: mainWindow.isFullScreen(),
    exportDir,
    pngCount: countPngFiles(exportDir),
  });
}

function createWindow() {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: 'VELT',
    backgroundColor: '#FAF9F6',
    autoHideMenuBar: true,
    fullscreenable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: Boolean(DEV_URL || process.env.VELT_DEVTOOLS === '1'),
    },
  });

  // Strict offline CSP: allow local assets + local/LAN WebSocket controllers only
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const csp = DEV_URL
      ? "default-src 'self' http://localhost:5173 ws://localhost:5173; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http://localhost:5173 ws://localhost:* ws://127.0.0.1:* ws://192.168.*:* ws://10.*:*;"
      : "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws://localhost:* ws://127.0.0.1:* ws://192.168.*:* ws://10.*:*;";
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });

  // Disable browser pinch-zoom & unintended navigation on interactive whiteboards
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
      broadcastWindowState();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (DEV_URL && url.startsWith(DEV_URL)) return;
    event.preventDefault();
  });

  // Intercept F11 for kiosk/fullscreen and prevent accidental student reloads in kiosk mode
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!mainWindow || mainWindow.isDestroyed() || input.type !== 'keyDown') return;
    const code = input.code || '';

    if (input.key === 'F11') {
      event.preventDefault();
      if (input.isAutoRepeat) return;
      const next = !mainWindow.isKiosk();
      mainWindow.setKiosk(next);
      broadcastWindowState();
      return;
    }

    // Block accidental page refresh/close/zoom shortcuts (via physical `code` for RU layouts too)
    if (mainWindow.isKiosk()) {
      const mod = input.control || input.meta;
      const isReload =
        input.key === 'F5' || (mod && (code === 'KeyR' || code === 'KeyW'));
      const isZoom =
        mod &&
        (code === 'Equal' ||
          code === 'Minus' ||
          code === 'Digit0' ||
          code === 'NumpadAdd' ||
          code === 'NumpadSubtract' ||
          code === 'Numpad0');
      if (isReload || isZoom) {
        event.preventDefault();
      }
    }
  });

  mainWindow.on('enter-full-screen', broadcastWindowState);
  mainWindow.on('leave-full-screen', broadcastWindowState);

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    if (settings.kioskOnStart) {
      mainWindow.setKiosk(true);
    } else {
      mainWindow.maximize();
    }
    mainWindow.show();
    broadcastWindowState();
  });

  if (DEV_URL) {
    mainWindow.loadURL(DEV_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ==================== IPC Handlers ====================

ipcMain.handle('velt:get-info', async () => {
  const exportDir = ensureExportDir(settings.exportDir);
  if (settings.exportDir !== exportDir) {
    settings = { ...settings, exportDir };
    saveSettings(settings);
  }
  return {
    isDesktop: true,
    platform: process.platform,
    version: app.getVersion(),
    exportDir,
    pngCount: countPngFiles(exportDir),
    isKiosk: mainWindow && !mainWindow.isDestroyed() ? mainWindow.isKiosk() : false,
    isFullScreen: mainWindow && !mainWindow.isDestroyed() ? mainWindow.isFullScreen() : false,
    kioskOnStart: Boolean(settings.kioskOnStart),
  };
});

function sanitizePngBaseName(rawName) {
  const base = path.basename(String(rawName || `velt-${Date.now()}.png`));
  const stripped = base.replace(/\.png$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return stripped || `velt-${Date.now()}`;
}

ipcMain.handle('velt:save-png', async (_event, payload) => {
  const { base64Data, filename } = payload || {};
  if (typeof base64Data !== 'string' || !base64Data) {
    throw new Error('Пустые данные изображения');
  }
  if (base64Data.length > MAX_PNG_BASE64_LEN) {
    throw new Error('Размер изображения превышает допустимый лимит (50 МБ)');
  }

  const buffer = Buffer.from(base64Data, 'base64');
  if (buffer.length < PNG_MAGIC.length || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Некорректный формат PNG');
  }

  // Strictly write to the currently configured exportDir (never silently divert to another folder)
  let exportDir;
  try {
    exportDir = assertWritableDir(settings.exportDir || getDefaultExportDir());
  } catch (err) {
    throw new Error(`Нет доступа к папке сохранения: ${settings.exportDir || ''} (${err.message})`);
  }

  const stem = sanitizePngBaseName(filename);
  let safeName = `${stem}.png`;
  let fullPath = path.join(exportDir, safeName);

  // Exclusive write (`wx`) with collision suffix so rapid saves never overwrite each other
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      safeName = attempt === 0 ? `${stem}.png` : `${stem}-${attempt}.png`;
      fullPath = path.join(exportDir, safeName);
      if (!isPathInsideDir(exportDir, fullPath)) {
        throw new Error('Недопустимый путь сохранения файла');
      }
      try {
        await fsp.writeFile(fullPath, buffer, { flag: 'wx' });
        break;
      } catch (writeErr) {
        if (writeErr && writeErr.code === 'EEXIST' && attempt < 99) {
          continue;
        }
        throw writeErr;
      }
    }

    const stat = await fsp.stat(fullPath);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error('Файл не удалось записать на диск');
    }

    const pngCount = countPngFiles(exportDir);
    broadcastWindowState();
    return { fullPath, filename: safeName, exportDir, sizeBytes: stat.size, pngCount };
  } catch (err) {
    throw new Error(`Ошибка записи PNG: ${err instanceof Error ? err.message : String(err)}`);
  }
});

ipcMain.handle('velt:pick-export-dir', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      canceled: true,
      exportDir: settings.exportDir,
      pngCount: countPngFiles(settings.exportDir),
    };
  }
  const wasKiosk = mainWindow.isKiosk();
  if (wasKiosk) mainWindow.setKiosk(false);

  let result;
  try {
    result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите папку для сохранения PNG',
      defaultPath: ensureExportDir(settings.exportDir),
      properties: ['openDirectory', 'createDirectory'],
    });
  } finally {
    if (wasKiosk && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setKiosk(true);
    }
  }

  if (result.canceled || result.filePaths.length === 0) {
    return {
      canceled: true,
      exportDir: settings.exportDir,
      pngCount: countPngFiles(settings.exportDir),
    };
  }

  let chosenDir;
  try {
    chosenDir = assertWritableDir(result.filePaths[0]);
  } catch (err) {
    return {
      canceled: false,
      exportDir: settings.exportDir,
      pngCount: countPngFiles(settings.exportDir),
      error: `Нет прав записи в выбранную папку (${err.message})`,
    };
  }

  settings = { ...settings, exportDir: chosenDir };
  saveSettings(settings);
  broadcastWindowState();
  return {
    canceled: false,
    exportDir: settings.exportDir,
    pngCount: countPngFiles(settings.exportDir),
  };
});

ipcMain.handle('velt:open-export-dir', async () => {
  const exportDir = ensureExportDir(settings.exportDir);
  const openError = await shell.openPath(exportDir);
  return { exportDir, error: openError || '' };
});

ipcMain.handle('velt:show-in-folder', async (_event, filePath) => {
  const exportDir = ensureExportDir(settings.exportDir);
  // Only allow revealing .png files strictly inside exportDir (blocks arbitrary path / UNC probing)
  if (
    typeof filePath === 'string' &&
    filePath &&
    !filePath.startsWith('\\\\') &&
    filePath.toLowerCase().endsWith('.png')
  ) {
    const resolved = path.resolve(filePath);
    if (isPathInsideDir(exportDir, resolved) && fs.existsSync(resolved)) {
      shell.showItemInFolder(resolved);
      return { ok: true };
    }
  }
  await shell.openPath(exportDir);
  return { ok: true };
});

ipcMain.handle('velt:set-kiosk', async (_event, enabled) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { isKiosk: false, isFullScreen: false };
  const target = Boolean(enabled);
  mainWindow.setKiosk(target);
  broadcastWindowState();
  return { isKiosk: mainWindow.isKiosk(), isFullScreen: mainWindow.isFullScreen() };
});

ipcMain.handle('velt:set-kiosk-on-start', async (_event, enabled) => {
  settings = { ...settings, kioskOnStart: Boolean(enabled) };
  saveSettings(settings);
  return { kioskOnStart: settings.kioskOnStart };
});

ipcMain.handle('velt:reset-settings', async () => {
  const exportDir = ensureExportDir(getDefaultExportDir());
  settings = {
    exportDir,
    kioskOnStart: false,
    wsUrl: 'ws://localhost:8765',
    autoFallback: true,
    // Preserve monotonic offline clock watermark across UI settings resets
    lastSeenClockMs: Number(settings.lastSeenClockMs || 0),
  };
  saveSettings(settings);
  if (mainWindow && mainWindow.isKiosk()) {
    mainWindow.setKiosk(false);
  }
  broadcastWindowState();
  return {
    isDesktop: true,
    platform: process.platform,
    version: app.getVersion(),
    exportDir,
    pngCount: countPngFiles(exportDir),
    isKiosk: mainWindow ? mainWindow.isKiosk() : false,
    isFullScreen: mainWindow ? mainWindow.isFullScreen() : false,
    kioskOnStart: false,
  };
});

ipcMain.handle('velt:quit', async () => {
  if (mainWindow && mainWindow.isKiosk()) {
    mainWindow.setKiosk(false);
  }
  app.quit();
});

// ==================== Security & Licensing IPC (Sanitized DTOs only) ====================

function buildPublicSecurityState(hwidSnapshot, licenseResult) {
  const runtimeInfo = guard
    ? guard.getRuntimeInfo()
    : { runtime: 'mvp-ts-stub', mode: 'mvp', abiVersion: 1, buildWatermark: 'MVP-LOCAL' };

  return {
    runtime: runtimeInfo.runtime,
    mode: runtimeInfo.mode,
    activationCode: hwidSnapshot.activationCode,
    license: licenseResult.publicInfo,
    integrityStatus: cachedIntegrityResult.status,
    checkedAtMs: licenseResult.verifiedAtMs,
  };
}

function broadcastSecurityState() {
  if (!mainWindow || mainWindow.isDestroyed() || !cachedSecurityState) return;
  mainWindow.webContents.send('velt:security:state-changed', cachedSecurityState);
}

async function initSecurityGuard() {
  const createVeltGuard = loadGuardFactory();
  guard = createVeltGuard({
    mode: process.env.VELT_GUARD_MODE === 'strict' ? 'strict' : 'mvp',
    getLastSeenClockMs: () => Number(settings.lastSeenClockMs || 0),
    setLastSeenClockMs: (ms) => {
      if (typeof ms === 'number' && ms > Number(settings.lastSeenClockMs || 0)) {
        settings = { ...settings, lastSeenClockMs: ms };
        saveSettings(settings);
      }
    },
  });

  // One-time startup HWID + offline Ed25519 license check (never runs during render loop)
  const hwidSnapshot = await guard.hwid.getSnapshot();
  const licenseResult = await guard.license.loadAndVerify(getLicensePath());
  if (licenseResult.payload && Array.isArray(licenseResult.payload.devices)) {
    guard.devices.loadDeviceBindings(licenseResult.payload.devices);
  }

  cachedSecurityState = buildPublicSecurityState(hwidSnapshot, licenseResult);

  // Asynchronous non-blocking integrity hook (never stalls UI or window startup)
  setImmediate(() => {
    if (!guard) return;
    guard.integrity
      .verifyAppIntegrity(app.getAppPath())
      .then((res) => {
        cachedIntegrityResult = res;
        if (cachedSecurityState) {
          cachedSecurityState = { ...cachedSecurityState, integrityStatus: res.status };
          broadcastSecurityState();
        }
      })
      .catch((err) => {
        console.warn('[VELT Guard] Async integrity check error:', err);
      });
  });
}

ipcMain.handle('velt:security:get-state', async () => {
  if (!cachedSecurityState && guard) {
    const hwidSnapshot = await guard.hwid.getSnapshot();
    const cached = guard.license.getCachedResult() || (await guard.license.loadAndVerify(getLicensePath()));
    cachedSecurityState = buildPublicSecurityState(hwidSnapshot, cached);
  }
  return cachedSecurityState;
});

ipcMain.handle('velt:security:get-activation-code', async () => {
  if (!guard) {
    throw new Error('Security guard is not initialized');
  }
  const snapshot = await guard.hwid.getSnapshot();
  // Salted factor digests only — safe for offline server activation/transfer, never raw serials
  const factors = {};
  for (const f of snapshot.factors) {
    factors[f.key] = f.hash;
  }
  return {
    activationCode: snapshot.activationCode,
    hwidVersion: snapshot.version,
    requestPayload: JSON.stringify({
      v: snapshot.version,
      compositeHash: snapshot.compositeHash,
      factors,
    }),
  };
});

ipcMain.handle('velt:security:import-license', async () => {
  if (!mainWindow || mainWindow.isDestroyed() || !guard) {
    return { canceled: true, ok: false, state: cachedSecurityState };
  }
  const wasKiosk = mainWindow.isKiosk();
  if (wasKiosk) mainWindow.setKiosk(false);

  let picked;
  try {
    picked = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите файл лицензии VELT (.velt)',
      properties: ['openFile'],
      filters: [{ name: 'VELT License', extensions: ['velt', 'json'] }],
    });
  } finally {
    if (wasKiosk && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setKiosk(true);
    }
  }

  if (picked.canceled || picked.filePaths.length === 0) {
    return { canceled: true, ok: false, state: cachedSecurityState };
  }

  try {
    const fileStat = await fsp.stat(picked.filePaths[0]);
    if (!fileStat.isFile() || fileStat.size > MAX_LICENSE_FILE_BYTES) {
      return {
        canceled: false,
        ok: false,
        state: cachedSecurityState,
        error: 'Файл лицензии слишком большой (максимум 64 КБ)',
      };
    }
    const raw = await fsp.readFile(picked.filePaths[0]);
    const verified = await guard.license.verifyBytes(new Uint8Array(raw));
    if (!verified.publicInfo.isValid) {
      return {
        canceled: false,
        ok: false,
        state: cachedSecurityState,
        error: verified.publicInfo.reason || 'Файл лицензии не прошёл проверку',
      };
    }

    const destPath = getLicensePath();
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await fsp.writeFile(destPath, raw);

    // Reload from disk to keep provider internal cache and device bindings consistent
    const active = await guard.license.loadAndVerify(destPath);
    if (active.payload && Array.isArray(active.payload.devices)) {
      guard.devices.loadDeviceBindings(active.payload.devices);
    }
    const snapshot = await guard.hwid.getSnapshot();
    cachedSecurityState = buildPublicSecurityState(snapshot, active);
    broadcastSecurityState();

    return { canceled: false, ok: true, state: cachedSecurityState };
  } catch (err) {
    return {
      canceled: false,
      ok: false,
      state: cachedSecurityState,
      error: err instanceof Error ? err.message : 'Ошибка чтения файла лицензии',
    };
  }
});

ipcMain.handle('velt:security:has-module', async (_event, moduleId) => {
  if (!guard || typeof moduleId !== 'string') return false;
  return guard.license.hasModule(moduleId);
});

ipcMain.handle('velt:security:get-integrity', async () => {
  return cachedIntegrityResult;
});

// ==================== App Lifecycle ====================

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      settings = loadSettings();
      const resolvedExportDir = ensureExportDir(settings.exportDir);
      settings = { ...settings, exportDir: resolvedExportDir };
      saveSettings(settings);

      await initSecurityGuard();
      createWindow();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[VELT] Fatal startup error:', err);
      dialog.showErrorBox('VELT — Ошибка запуска', message);
      app.quit();
      return;
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });
}

app.on('before-quit', () => {
  guard?.dispose();
  guard = null;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
