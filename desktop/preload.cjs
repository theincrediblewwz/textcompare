const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('textCompareDesktop', {
  chooseDirectory: (current) => ipcRenderer.invoke('storage:choose-directory', current),
  saveMarkdown: (draft) => ipcRenderer.invoke('document:save-markdown', draft),
  revealExport: () => ipcRenderer.invoke('document:reveal-export'),
});
