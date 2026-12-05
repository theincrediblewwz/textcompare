import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startService } from '../server/service.mjs';

app.setName('文本对比');
app.enableSandbox();

let window;
let service;

function openWindow(page) {
  if (!service) return;
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (page === 'settings') window.webContents.executeJavaScript("location.hash = '#settings'").catch(() => {});
    return;
  }

  const isMac = process.platform === 'darwin';
  const url = new URL(service.url);
  if (isMac) url.searchParams.set('window', 'mac');
  if (page === 'settings') url.hash = 'settings';

  window = new BrowserWindow({
    title: '文本对比',
    width: 1320,
    height: 900,
    minWidth: 760,
    minHeight: 540,
    backgroundColor: '#f7f9fc',
    show: false,
    ...(isMac && { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 12 } }),
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== new URL(service.url).origin) event.preventDefault();
  });
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => { window = undefined; });
  window.loadURL(url.href).catch((error) => dialog.showErrorBox('无法打开文本对比', error.message));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', openWindow);
  app.on('activate', openWindow);
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', () => service?.server?.close());
  app.whenReady().then(async () => {
    service = await startService();
    ipcMain.handle('storage:choose-directory', async (event, current) => {
      if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('文件夹选择只能从文本对比窗口打开。');
      }
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: '选择数据文件夹',
        defaultPath: typeof current === 'string' && isAbsolute(current) ? current : app.getPath('home'),
        buttonLabel: '选择',
        properties: ['openDirectory', 'createDirectory'],
      });
      return canceled ? '' : filePaths[0];
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: '文本对比',
        submenu: [
          { role: 'about', label: '关于文本对比' },
          { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => openWindow('settings') },
          { type: 'separator' },
          { role: 'hide', label: '隐藏文本对比' },
          { role: 'quit', label: '退出文本对比' },
        ],
      },
      {
        label: '文件',
        submenu: [
          { label: '打开文本对比窗口', accelerator: 'CmdOrCtrl+N', click: openWindow },
          { label: '在浏览器中打开', accelerator: 'CmdOrCtrl+Shift+O', click: () => shell.openExternal(service.url) },
          { role: 'close', label: '关闭窗口' },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
          { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' },
        ],
      },
      { role: 'viewMenu', label: '显示' },
      { role: 'windowMenu', label: '窗口' },
    ]));
    openWindow();
  }).catch((error) => {
    dialog.showErrorBox('无法启动文本对比', error.message);
    app.quit();
  });
}
