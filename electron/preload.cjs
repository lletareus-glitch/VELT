const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('veltDesktop', {
  getInfo: () => ipcRenderer.invoke('velt:get-info'),
  savePng: (base64Data, filename) => ipcRenderer.invoke('velt:save-png', { base64Data, filename }),
  pickExportDir: () => ipcRenderer.invoke('velt:pick-export-dir'),
  openExportDir: () => ipcRenderer.invoke('velt:open-export-dir'),
  showInFolder: (filePath) => ipcRenderer.invoke('velt:show-in-folder', filePath),
  setKiosk: (enabled) => ipcRenderer.invoke('velt:set-kiosk', enabled),
  setKioskOnStart: (enabled) => ipcRenderer.invoke('velt:set-kiosk-on-start', enabled),
  resetSettings: () => ipcRenderer.invoke('velt:reset-settings'),
  quit: () => ipcRenderer.invoke('velt:quit'),
  onWindowState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('velt:window-state', listener);
    return () => ipcRenderer.removeListener('velt:window-state', listener);
  },

  /**
   * Read-only / sanitized security & licensing IPC bridge.
   * Never exposes raw device secrets, private keys, or cryptographic oracles to renderer.
   * Device challenge-response auth happens strictly inside main/bridge, never in renderer.
   */
  security: {
    getState: () => ipcRenderer.invoke('velt:security:get-state'),
    getActivationCode: () => ipcRenderer.invoke('velt:security:get-activation-code'),
    importLicense: () => ipcRenderer.invoke('velt:security:import-license'),
    hasModule: (moduleId) => ipcRenderer.invoke('velt:security:has-module', moduleId),
    getIntegrity: () => ipcRenderer.invoke('velt:security:get-integrity'),
    onStateChange: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('velt:security:state-changed', listener);
      return () => ipcRenderer.removeListener('velt:security:state-changed', listener);
    },
  },
});
