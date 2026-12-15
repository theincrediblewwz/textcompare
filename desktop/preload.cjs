const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('textCompareDesktop', {
  setImmersive: (enabled) => ipcRenderer.send('window:immersive', enabled),
  chooseDirectory: (current) => ipcRenderer.invoke('storage:choose-directory', current),
  saveMarkdown: (draft) => ipcRenderer.invoke('document:save-markdown', draft),
  revealExport: () => ipcRenderer.invoke('document:reveal-export'),
});
