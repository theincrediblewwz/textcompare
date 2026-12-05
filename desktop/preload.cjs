const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('textCompareDesktop', {
  chooseDirectory: (current) => ipcRenderer.invoke('storage:choose-directory', current),
});
