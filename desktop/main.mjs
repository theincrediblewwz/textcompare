import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startService } from '../server/service.mjs';
import { bonjour } from '../server/bonjour.mjs';
import { writeUniqueFile } from '../server/library-files.mjs';
import { MAX_FILE_BYTES } from '../shared/documents.mjs';

// Keep Chromium storage, editor preferences and the single-instance lock shared
// with pre-rename installs. Explicit app profiles (e.g. isolated tests) win.
const legacyProfile = join(app.getPath('appData'), '文本对比');
if (!app.commandLine.hasSwitch('user-data-dir') && existsSync(legacyProfile)) {
  app.setPath('userData', legacyProfile);
  app.setPath('sessionData', legacyProfile);
}
app.setName('稿序');
app.enableSandbox();

let window;
let service;
let lastExport;
let preparingClose;
let approvedClose;

function closeAfterSaving(event, proceed) {
  const current = window;
  if (!current || approvedClose === current) return;
  event.preventDefault();
  if (preparingClose === current) return;
  preparingClose = current;
  void (async () => {
    try {
      const protectedDraft = await current.webContents.executeJavaScript(
        'window.textCompareFlushDrafts?.() ?? true',
      ).catch(() => false);
      if (current.isDestroyed()) return;
      if (protectedDraft !== true) {
        const reading = protectedDraft === 'reading-progress';
        const { response } = await dialog.showMessageBox(current, {
          type: 'warning', message: reading ? '阅读进度尚未保存' : '当前草稿尚未备份',
          detail: reading ? '可以回到窗口，再试一次保存当前位置和对比文件。' : '继续编辑可以保留当前输入，再试一次自动保存。',
          buttons: ['返回窗口', reading ? '直接关闭' : '放弃未备份内容并关闭'], defaultId: 0, cancelId: 0,
        });
        if (response === 0 || current.isDestroyed()) return;
      }
      approvedClose = current;
      proceed(current);
    } finally {
      if (preparingClose === current) preparingClose = undefined;
    }
  })().catch((error) => dialog.showErrorBox('无法关闭稿序', error.message));
}

function fromWorkspace(event) {
  return event.sender === window?.webContents && event.senderFrame === event.sender.mainFrame;
}

function openWindow(page) {
  if (!service) return false;
  const hash = typeof page === 'string' ? page : '';
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return hash ? window.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).then(() => true, () => false) : true;
  }

  const isMac = process.platform === 'darwin';
  const url = new URL(service.url);
  if (isMac) url.searchParams.set('window', 'mac');
  if (hash) url.hash = hash;

  window = new BrowserWindow({
    title: '稿序',
    width: 1320,
    height: 900,
    minWidth: 760,
    minHeight: 540,
    backgroundColor: '#f7f9fc',
    show: false,
    ...(isMac && { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 15 } }),
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (isMac) {
    // A reload recreates the editor in normal mode.
    window.webContents.on('did-navigate', () => window?.setWindowButtonVisibility(true));
  }
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== new URL(service.url).origin) event.preventDefault();
  });
  window.webContents.on('will-prevent-unload', (event) => { if (approvedClose === window) event.preventDefault(); });
  window.once('ready-to-show', () => window?.show());
  window.on('close', (event) => closeAfterSaving(event, (current) => current.close()));
  window.on('closed', () => { window = undefined; approvedClose = undefined; });
  return window.loadURL(url.href).then(() => true, (error) => {
    dialog.showErrorBox('无法打开稿序', error.message);
    return false;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', openWindow);
  app.on('activate', openWindow);
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', (event) => closeAfterSaving(event, () => app.quit()));
  app.on('will-quit', () => service?.server?.close());
  app.whenReady().then(async () => {
    service = await startService({ openInDesktop: openWindow, discovery: bonjour() });
    ipcMain.on('window:immersive', (event, enabled) => {
      if (process.platform === 'darwin' && fromWorkspace(event) && typeof enabled === 'boolean') {
        window.setWindowButtonVisibility(!enabled);
      }
    });
    ipcMain.handle('storage:choose-directory', async (event, current) => {
      if (!fromWorkspace(event)) {
        throw new Error('文件夹选择只能从稿序窗口打开。');
      }
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: '选择数据文件夹',
        defaultPath: typeof current === 'string' && isAbsolute(current) ? current : app.getPath('home'),
        buttonLabel: '选择',
        properties: ['openDirectory', 'createDirectory'],
      });
      return canceled ? '' : filePaths[0];
    });
    ipcMain.handle('document:save-markdown', async (event, draft) => {
      if (!fromWorkspace(event)) throw new Error('请从稿序窗口导出文档。');
      if (typeof draft?.name !== 'string' || !/^[^/\\\x00-\x1f]{1,251}\.md$/i.test(draft.name)
        || typeof draft.text !== 'string' || draft.text.includes('\0') || Buffer.byteLength(draft.text) > MAX_FILE_BYTES) {
        throw new Error('请选择 5 MB 以内的有效 Markdown 文档。');
      }
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: '导出 Markdown', defaultPath: join(app.getPath('downloads'), draft.name),
        buttonLabel: '导出', filters: [{ name: 'Markdown', extensions: ['md'] }], properties: ['createDirectory'],
      });
      if (canceled || !filePath) return null;
      const chosen = basename(filePath);
      const filename = /\.md$/i.test(chosen) ? chosen : chosen + '.md';
      const saved = await writeUniqueFile(dirname(filePath), filename, draft.text);
      lastExport = saved.path;
      return { filename: saved.name, path: saved.path };
    });
    ipcMain.handle('document:reveal-export', (event) => {
      if (fromWorkspace(event) && lastExport) shell.showItemInFolder(lastExport);
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: '稿序',
        submenu: [
          { role: 'about', label: '关于稿序' },
          { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => openWindow('settings') },
          { type: 'separator' },
          { role: 'hide', label: '隐藏稿序' },
          { role: 'quit', label: '退出稿序' },
        ],
      },
      {
        label: '文件',
        submenu: [
          { label: '打开稿序窗口', accelerator: 'CmdOrCtrl+N', click: openWindow },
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
    dialog.showErrorBox('无法启动稿序', error.message);
    app.quit();
  });
}
