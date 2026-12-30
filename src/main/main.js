'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  ipcMain,
  screen,
  nativeImage,
  globalShortcut,
  shell,
  protocol,
  Notification,
} = require('electron');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { ConfigStore } = require('./config');
const { ClockService } = require('./clock');
const { WindowManager } = require('./windows');
const { Updater } = require('./updater');
const { CalendarWindow } = require('./calendar-window');
const { registerAppProtocol, createSettingsWindow } = require('./shell');

const ROOT = path.resolve(__dirname, '..', '..');

// 可选的文件日志（GUI 进程默认没有控制台输出）
const LOG_FILE = process.env.CLOCK_LOG || null;
const log = (msg) => {
  if (!LOG_FILE) return;
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* 忽略 */
  }
};
process.on('uncaughtException', (err) => log(`uncaught: ${err?.stack || err}`));
process.on('unhandledRejection', (err) => log(`unhandled: ${err?.stack || err}`));
log(`boot argv=${process.argv.join(' ')}`);

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

const args = process.argv.slice(1);
const argValue = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const CAPTURE_DIR = argValue('capture');

// 用户数据放在纯 ASCII 目录（默认名字是中文，个别环境会出问题）；
// 命令行显式指定 --user-data-dir 时尊重传入值（便于测试与便携使用）
try {
  if (!args.some((a) => a.startsWith('--user-data-dir'))) {
    app.setPath('userData', path.join(app.getPath('appData'), 'desktop-clock-widget'));
  }
} catch (err) {
  console.error('[app] setPath failed', err);
}

let tray = null;
let settingsWin = null;
let windowManager = null;
let clock = null;
let config = null;
let quitting = false;
let updater = null;
let updateTimer = null;
let availableUpdate = null;
let lastDragEndAt = 0;
let failedHotkeys = [];
let lastFailedHotkeyKey = '';
let registeredHotkeySignature = '';
let calendarWindow = null;
let hoverPollTimer = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (windowManager) windowManager.showAll();
    openSettings();
  });
}

app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// 低内存模式：在窗口/GPU 初始化之前读取配置，决定是否关闭 GPU 加速
try {
  const earlyConfig = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8'));
  if (earlyConfig?.behavior?.lowMemory === true) {
    app.commandLine.appendSwitch('disable-gpu');
    log('low-memory mode: GPU disabled');
  }
} catch {
  /* 首次运行没有配置文件，忽略 */
}

function applyAutostart(enabled) {
  try {
    const args = app.isPackaged ? [] : [ROOT];
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      path: process.execPath,
      args,
    });
  } catch (err) {
    console.error('[autostart] failed', err);
  }
}

function displayList() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: `屏幕 ${i + 1}${d.id === primaryId ? '（主屏）' : ''} · ${d.size.width}×${d.size.height}`,
    primary: d.id === primaryId,
    bounds: d.bounds,
    workArea: d.workArea,
    scaleFactor: d.scaleFactor,
  }));
}

function pushConfig() {
  const payload = { config: config.get(), layout: windowManager.layoutSnapshot(), displays: displayList() };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('config:changed', payload);
  }
}

function updateInstance(id, patch) {
  const cfg = config.get();
  const instances = cfg.instances.map((inst) => (inst.id === id ? { ...inst, ...patch } : inst));
  config.update({ instances });
}

function addInstance(displayId = 'auto') {
  const cfg = config.get();
  const used = new Set(cfg.instances.map((i) => i.id));
  let n = cfg.instances.length + 1;
  let id = `screen-${n}`;
  while (used.has(id)) {
    n += 1;
    id = `screen-${n}`;
  }
  const instances = [
    ...cfg.instances,
    { id, name: `时钟 ${n}`, displayId, preset: null, bounds: null, hidden: false },
  ];
  config.update({ instances });
  return id;
}

function removeInstance(id) {
  const cfg = config.get();
  if (cfg.instances.length <= 1) return false;
  config.update({ instances: cfg.instances.filter((i) => i.id !== id) });
  return true;
}

function createOnePerDisplay() {
  const displays = displayList();
  const existing = config.get().instances;
  const instances = displays.map((d, i) => {
    const prev = existing[i];
    return {
      id: prev?.id || `screen-${i + 1}`,
      name: prev?.name || `时钟 ${i + 1}`,
      displayId: d.id,
      preset: prev?.preset ?? null,
      bounds: null,
      hidden: false,
    };
  });
  config.update({ instances });
}

function buildWidgetMenu(instanceId) {
  const cfg = config.get();
  const inst = cfg.instances.find((i) => i.id === instanceId);
  const presetLabels = {
    minimal: '极简时间',
    standard: '时间 + 日期',
    full: '完整信息',
    lunar: '农历详情',
    single: '单行紧凑',
  };
  return Menu.buildFromTemplate([
    {
      label: '显示模式',
      submenu: [
        {
          label: '跟随全局设置',
          type: 'radio',
          checked: !inst?.preset,
          click: () => updateInstance(instanceId, { preset: null }),
        },
        { type: 'separator' },
        ...Object.entries(presetLabels).map(([id, label]) => ({
          label,
          type: 'radio',
          checked: inst?.preset === id,
          click: () => updateInstance(instanceId, { preset: id }),
        })),
      ],
    },
    { type: 'separator' },
    {
      label: '始终置顶',
      type: 'radio',
      checked: cfg.window.layer === 'alwaysOnTop',
      click: () => config.update({ window: { layer: 'alwaysOnTop' } }),
    },
    {
      label: '固定在桌面层',
      type: 'radio',
      checked: cfg.window.layer === 'desktop',
      click: () => config.update({ window: { layer: 'desktop' } }),
    },
    { type: 'separator' },
    {
      label: '锁定位置',
      type: 'checkbox',
      checked: cfg.window.locked,
      click: () => config.update({ window: { locked: !cfg.window.locked } }),
    },
    {
      label: '鼠标点击穿透',
      type: 'checkbox',
      checked: cfg.window.clickThrough,
      click: () => config.update({ window: { clickThrough: !cfg.window.clickThrough } }),
    },
    { type: 'separator' },
    { label: '显示日历卡片', click: () => calendarWindow?.show(instanceId) },
    { label: '隐藏这个时钟', click: () => updateInstance(instanceId, { hidden: true }) },
    { label: '立即对齐网络时间', click: () => clock.sync() },
    { label: '设置…', click: () => openSettings() },
    { type: 'separator' },
    { label: '退出硕果工坊-轻便时钟', click: () => quitApp() },
  ]);
}

function rebuildTrayMenu() {
  if (!tray) return;
  const cfg = config.get();
  const presetLabels = {
    minimal: '极简时间',
    standard: '时间 + 日期',
    full: '完整信息',
    lunar: '农历详情',
    single: '单行紧凑',
  };
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...(availableUpdate
        ? [
            { label: `发现新版本 v${availableUpdate}，点击更新`, click: () => openSettings('about') },
            { type: 'separator' },
          ]
        : []),
      { label: windowManager?.hiddenAll ? '显示所有时钟' : '隐藏所有时钟', click: () => windowManager?.toggleAll() },
      { label: `添加时钟窗口（共 ${cfg.instances.length} 个）`, click: () => addInstance('auto') },
      { type: 'separator' },
      {
        label: '显示模式',
        submenu: Object.entries(presetLabels).map(([id, label]) => ({
          label,
          type: 'radio',
          checked: cfg.content.preset === id,
          click: () => config.update({ content: { preset: id } }),
        })),
      },
      {
        label: '窗口层级',
        submenu: [
          {
            label: '始终置顶',
            type: 'radio',
            checked: cfg.window.layer === 'alwaysOnTop',
            click: () => config.update({ window: { layer: 'alwaysOnTop' } }),
          },
          {
            label: '固定在桌面层',
            type: 'radio',
            checked: cfg.window.layer === 'desktop',
            click: () => config.update({ window: { layer: 'desktop' } }),
          },
        ],
      },
      { type: 'separator' },
      { label: '立即同步网络时间', click: () => clock.sync() },
      { label: '时间源：' + (cfg.clock.source === 'ntp' ? '网络授时' : '本机系统时间'), enabled: false },
      { type: 'separator' },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: cfg.behavior.autostart,
        click: () => config.update({ behavior: { autostart: !cfg.behavior.autostart } }),
      },
      { label: '设置…', click: () => openSettings() },
      { type: 'separator' },
      { label: '退出', click: () => quitApp() },
    ]),
  );
}

function createTray() {
  const iconPath = path.join(ROOT, 'resources', 'tray.png');
  let image = nativeImage.createEmpty();
  if (fs.existsSync(iconPath)) {
    image = nativeImage.createFromPath(iconPath);
    if (process.platform === 'win32') image = image.resize({ width: 16, height: 16 });
  }
  tray = new Tray(image);
  log(`tray icon empty=${image.isEmpty()} size=${JSON.stringify(image.getSize())}`);
  tray.setToolTip('硕果工坊-轻便时钟');
  rebuildTrayMenu();
  tray.on('double-click', () => openSettings());
  tray.on('click', () => openSettings());
}

/** 发现新版本时主动提示（系统通知 + 托盘菜单项），点击直达「关于」页的更新卡片 */
function notifyUpdate(version) {
  log(`update available: v${version}`);
  try {
    if (!Notification.isSupported()) return;
    const toast = new Notification({
      title: '硕果工坊-轻便时钟有新版本',
      body: `v${version} 已发布，点击打开设置即可一键更新`,
      silent: true,
    });
    toast.on('click', () => openSettings('about'));
    toast.show();
  } catch {
    /* 系统通知不可用时静默，托盘菜单里仍会显示 */
  }
}

function openSettings(tab) {  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    if (tab) settingsWin.webContents.send('settings:tab', tab);
    return;
  }
  try {
    settingsWin = createSettingsWindow({ rootDir: ROOT, tab });
    log('settings window created');
    settingsWin.webContents.on('did-fail-load', (_e, code, desc, url) => log(`[settings] load failed ${code} ${desc} ${url}`));
    settingsWin.webContents.on('console-message', (event) => log(`[settings] ${event.message} (${event.sourceId}:${event.lineNumber})`));
    settingsWin.once('ready-to-show', () => log('settings ready-to-show'));
    settingsWin.on('closed', () => {
      settingsWin = null;
      log('settings closed');
    });
  } catch (err) {
    log(`[settings] create failed ${err?.stack || err}`);
  }
}

/**
 * 悬浮触发：主进程轮询光标位置来驱动显示/隐藏。
 * 这么做有两个原因：
 *   1. 点击穿透时窗口收不到任何鼠标事件（Electron 的 forward 也不可靠）
 *   2. 悬停区域要同时覆盖「时钟 + 日历卡片」，否则从时钟移到日历的途中会误判为离开
 */
function startHoverPoll() {
  clearInterval(hoverPollTimer);
  hoverPollTimer = null;
  const calCfg = config.get().calendar;
  if (!calCfg.enabled || calCfg.trigger !== 'hover') return;

  let showTimer = null;
  let hideTimer = null;

  const insideRect = (point, rect) =>
    point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;

  hoverPollTimer = setInterval(() => {
    if (!windowManager) return;
    // 拖动时钟时不要弹出日历：日历不会跟着窗口走，拖完再按悬浮逻辑决定
    if (windowManager.drag || Date.now() - lastDragEndAt < 600) {
      clearTimeout(showTimer);
      showTimer = null;
      return;
    }
    const point = screen.getCursorScreenPoint();

    let hoveredInstance = null;
    for (const [id, win] of windowManager.windows) {
      if (win.isDestroyed() || !win.isVisible()) continue;
      const b = win.getBounds();
      const r = windowManager.panelRectFor(id);
      const hit = r ? { x: b.x + r.x, y: b.y + r.y, width: r.width, height: r.height } : b;
      if (insideRect(point, hit)) {
        hoveredInstance = id;
        break;
      }
    }

    const overCalendar = insideRect(point, calendarWindow?.hitRect() || { x: 0, y: 0, width: 0, height: 0 });
    const cfg = config.get().calendar;

    if (hoveredInstance) {
      clearTimeout(hideTimer);
      hideTimer = null;
      if (!calendarWindow?.isVisible() && !showTimer) {
        const target = hoveredInstance;
        showTimer = setTimeout(() => {
          showTimer = null;
          calendarWindow?.show(target);
        }, Math.max(0, cfg.hoverDelayMs ?? 250));
        if (showTimer.unref) showTimer.unref();
      }
    } else if (overCalendar) {
      // 鼠标已经移到日历上：取消一切隐藏，给它足够时间操作
      clearTimeout(hideTimer);
      clearTimeout(showTimer);
      hideTimer = null;
      showTimer = null;
    } else {
      clearTimeout(showTimer);
      showTimer = null;
      if (calendarWindow?.isVisible() && cfg.hideMode === 'auto' && !hideTimer) {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          calendarWindow?.hide();
        }, Math.max(200, cfg.hideDelayMs ?? 800));
        if (hideTimer.unref) hideTimer.unref();
      }
    }
  }, 100);
  if (hoverPollTimer.unref) hoverPollTimer.unref();
}

function registerShortcuts() {
  const cfg = config.get();
  const signature = `${cfg.hotkeys.toggle}|${cfg.hotkeys.sync}`;
  // 快捷键没变就别反复注销/注册，否则每次改配置都会重新触发一次“注册失败”通知
  if (signature === registeredHotkeySignature) return;
  registeredHotkeySignature = signature;

  globalShortcut.unregisterAll();
  const failed = [];
  const register = (accelerator, handler) => {
    if (!accelerator) return;
    try {
      if (!globalShortcut.register(accelerator, handler)) failed.push(accelerator);
    } catch {
      failed.push(accelerator);
    }
  };

  register(cfg.hotkeys.toggle, () => windowManager?.toggleAll());
  register(cfg.hotkeys.sync, () => clock?.sync());

  const failedKey = failed.join('|');
  const changed = failedKey !== lastFailedHotkeyKey;
  failedHotkeys = failed;
  lastFailedHotkeyKey = failedKey;

  if (failed.length) log(`hotkeys register failed: ${failed.join(', ')}`);
  // 只在失败列表发生变化时通知界面，避免任何配置改动都弹一次提示
  if (changed && settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.webContents.send('hotkeys:failed', failed);
  }
}

function quitApp() {
  quitting = true;
  config?.flush();
  windowManager?.layout.flush?.();
  app.quit();
}

function registerIpc() {
  ipcMain.handle('app:bootstrap', () => ({
    config: config.get(),
    layout: windowManager.layoutSnapshot(),
    displays: displayList(),
    clock: clock.state(),
    info: {
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      platform: process.platform,
      userData: app.getPath('userData'),
      timeZones: Intl.supportedValuesOf('timeZone'),
      systemTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      appPath: ROOT,
      failedHotkeys: failedHotkeys.slice(),
    },
  }));

  ipcMain.handle('config:get', () => config.get());
  ipcMain.handle('config:set', (_e, patch) => {
    config.update(patch);
    return config.get();
  });
  ipcMain.handle('config:reset', () => {
    config.reset();
    return config.get();
  });
  ipcMain.handle('clock:state', () => clock.state());
  ipcMain.handle('clock:sync', async () => {
    const state = await clock.sync();
    return state;
  });
  ipcMain.handle('layout:get', () => ({
    layout: windowManager.layoutSnapshot(),
    displays: displayList(),
  }));
  ipcMain.handle('layout:reset', () => {
    windowManager.resetLayout();
    return windowManager.layoutSnapshot();
  });
  ipcMain.handle('instance:add', (_e, { displayId } = {}) => {
    const id = addInstance(displayId || 'auto');
    return { id, instances: config.get().instances };
  });
  ipcMain.handle('instance:remove', (_e, { id } = {}) => {
    const ok = removeInstance(id);
    return { ok, instances: config.get().instances };
  });
  ipcMain.handle('instance:update', (_e, { id, patch } = {}) => {
    if (id && patch) updateInstance(id, patch);
    return config.get();
  });
  ipcMain.handle('instances:one-per-display', () => {
    createOnePerDisplay();
    return { instances: config.get().instances, layout: windowManager.layoutSnapshot() };
  });
  ipcMain.handle('app:openSettings', () => openSettings());
  ipcMain.handle('app:quit', () => quitApp());
  ipcMain.handle('app:openDataFolder', () => shell.openPath(app.getPath('userData')));
  ipcMain.handle('app:setAutostart', (_e, enabled) => {
    config.update({ behavior: { autostart: Boolean(enabled) } });
    return Boolean(enabled);
  });
  ipcMain.handle('app:relaunch', () => {
    config.flush();
    windowManager?.layout.flush?.();
    app.relaunch();
    app.exit(0);
  });

  // —— 版本更新 ——
  ipcMain.handle('update:state', () => updater?.state() ?? null);  ipcMain.handle('update:check', async () => (updater ? updater.check({ force: true }) : null));
  ipcMain.handle('update:download', async () => (updater ? updater.download() : null));
  ipcMain.handle('update:apply', async () => {
    if (!updater) return { ok: false, error: '更新器未初始化' };
    const result = await updater.apply();
    if (result.ok) {
      log('update: applying, quitting for update');
      setTimeout(() => {
        quitting = true;
        config.flush();
        windowManager?.layout.flush?.();
        app.exit(0);
      }, 400);
    }
    return result;
  });
  ipcMain.handle('hotkeys:state', () => failedHotkeys.slice());

  // —— 日历浮层 ——
  ipcMain.on('calendar:toggle', (_e, instanceId) => calendarWindow?.toggle(instanceId));
  ipcMain.on('calendar:show', (_e, instanceId) => calendarWindow?.show(instanceId));
  ipcMain.on('calendar:hide', () => calendarWindow?.hide());
  ipcMain.on('calendar:size', (_e, size) => calendarWindow?.setSize(size));
  ipcMain.on('calendar:panel-rect', (_e, rect) => calendarWindow?.setPanelRect(rect));
  ipcMain.on('widget:panel-rect', (event, rect) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const id = win ? windowManager.idOf(win) : null;
    if (id) windowManager.setPanelRect(id, rect);
  });
  ipcMain.on('calendar:enter', () => calendarWindow?.cancelHide());
  ipcMain.on('calendar:leave', () => calendarWindow?.scheduleHide(config.get().calendar.hideDelayMs));
  ipcMain.on('calendar:close', () => calendarWindow?.hide());

  ipcMain.on('widget:size', (event, size) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    windowManager.resizeToContent(win, size);
    // 尺寸变了会挪动时钟，日历跟着重新贴回去，避免“分家”
    const id = windowManager.idOf(win);
    if (id && calendarWindow?.isVisible() && calendarWindow.anchorId === id) calendarWindow.position();
  });

  ipcMain.on('widget:snap', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) windowManager.snapIfNeeded(win);
  });

  ipcMain.on('widget:drag-start', (event, point) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) windowManager.beginDrag(win, point);
  });
  ipcMain.on('widget:drag-move', (event, point) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) windowManager.dragTo(point);
  });
  ipcMain.on('widget:drag-end', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) windowManager.endDrag();
    lastDragEndAt = Date.now();
  });

  ipcMain.on('widget:contextmenu', (event, instanceId) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    buildWidgetMenu(instanceId).popup({ window: win });
  });

  ipcMain.on('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
  });
  ipcMain.on('settings:minimize', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.minimize();
  });
  ipcMain.on('settings:toast', (_e, msg) => console.log('[settings]', msg));
}

async function runCapture(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const wins = BrowserWindow.getAllWindows();
    for (const win of wins) {
      log(`[capture] win ${win.getTitle()} visible=${win.isVisible()} bounds=${JSON.stringify(win.getBounds())}`);
      win.showInactive();
    }
    await new Promise((r) => setTimeout(r, 2400));
    // 开发调试：截图前在页面里执行一段脚本（例如展开某个下拉框）
    if (process.env.CLOCK_CAPTURE_JS) {
      for (const win of wins) {
        await win.webContents
          .executeJavaScript(process.env.CLOCK_CAPTURE_JS)
          .then((r) => log(`[capture] js result ${JSON.stringify(r)}`))
          .catch((err) => log(`[capture] js failed ${err}`));
      }
      await new Promise((r) => setTimeout(r, 600));
    }
    // JS 可能新建了窗口（例如日历浮层），这里重新取一次窗口列表
    const captureWins = BrowserWindow.getAllWindows();
    for (const win of captureWins) {
      if (win.isDestroyed()) continue;
      if (!win.isVisible()) win.showInactive();
      const diag = await win.webContents
        .executeJavaScript(
          `(() => {
            const p = document.querySelector('.panel');
            const r = p ? p.getBoundingClientRect() : null;
            return {
              ready: document.readyState,
              bodyLen: document.body.innerHTML.length,
              hasPanel: Boolean(p),
              rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
              bg: p ? getComputedStyle(p).backgroundColor : null,
              innerW: window.innerWidth,
              innerH: window.innerHeight,
              lunar: typeof window.Solar,
              text: (p ? p.innerText : document.body.innerText).slice(0, 160),
            };
          })()`,
        )
        .catch((err) => ({ error: String(err) }));
      log(`[capture diag] ${JSON.stringify(diag)}`);
      const name =
        win === settingsWin
          ? 'settings'
          : win === calendarWindow?.win
            ? 'calendar'
            : `widget-${windowManager.idOf(win) || 'x'}`;
      const image = await win.webContents.capturePage();
      fs.writeFileSync(path.join(dir, `${name}.png`), image.toPNG());
    }
    log(`[capture] wrote ${wins.length} windows to ${dir}`);
  } catch (err) {
    log(`[capture] failed ${err?.stack || err}`);
  } finally {
    quitting = true;
    config?.flush();
    app.exit(0);
  }
}

app.whenReady().then(() => {
  log(`ready userData=${app.getPath('userData')} name=${app.getName()}`);
  registerAppProtocol(ROOT);

  const userData = app.getPath('userData');
  try {
    fs.mkdirSync(userData, { recursive: true });
  } catch (err) {
    // 目录不可写时仍允许运行（配置保存在内存里），避免直接启动失败
    log(`[app] userData not writable ${err.message}`);
  }

  config = new ConfigStore(path.join(userData, 'config.json'));
  clock = new ClockService(config);
  windowManager = new WindowManager({
    config,
    clock,
    rootDir: ROOT,
    userDataDir: userData,
    onRequestSettings: () => openSettings(),
    log,
  });

  registerIpc();
  createTray();
  windowManager.sync();
  log('windows synced');
  calendarWindow = new CalendarWindow({ config, rootDir: ROOT, windowManager, log });
  // 预创建日历窗口（隐藏）：首帧就绪后，悬浮时不会先闪一下空白再变成正确尺寸
  if (config.get().calendar.enabled) calendarWindow.ensure();
  startHoverPoll();
  applyAutostart(config.get().behavior.autostart);
  registerShortcuts();

  // 开发调试：CLOCK_AUTOTEST_LAYOUT=1 时验证「切换穿透/锁定会不会把窗口挪走」
  if (process.env.CLOCK_AUTOTEST_LAYOUT) {
    const logBounds = (tag) => {
      for (const [id, win] of windowManager.windows) {
        if (!win.isDestroyed()) log(`[autotest] ${tag} ${id} ${JSON.stringify(win.getBounds())}`);
      }
      log(`[autotest] ${tag} layout=${JSON.stringify(windowManager.layout.data)}`);
    };
    setTimeout(() => {
      logBounds('initial');
      calendarWindow?.show('main');
      setTimeout(() => {
        log(`[autotest] before-drag calendarVisible=${calendarWindow?.isVisible()}`);
        const mainWin = windowManager.windowFor('main');
        if (mainWin) {
          const b = mainWin.getBounds();
          windowManager.beginDrag(mainWin, { x: b.x + 40, y: b.y + 40 });
          windowManager.dragTo({ x: b.x + 300, y: b.y + 200 });
          windowManager.dragTo({ x: b.x + 360, y: b.y + 240 });
          windowManager.endDrag();
        }
        logBounds('after-drag');
        log(`[autotest] after-drag calendarVisible=${calendarWindow?.isVisible()}`);
        config.update({ window: { clickThrough: true } });
        setTimeout(() => {
          logBounds('clickThrough-on');
          config.update({ window: { clickThrough: false, locked: true } });
          setTimeout(() => {
            logBounds('locked-on');
            config.update({ window: { locked: false } });
            setTimeout(() => {
              logBounds('unlocked');
              app.quit();
            }, 600);
          }, 600);
        }, 600);
      }, 900);
    }, 3500);
  }

  // —— 版本更新：启动 8 秒后检查一次，之后每 6 小时一次 ——
  updater = new Updater({ app, currentVersion: app.getVersion(), config });
  updater.on('state', (state) => {
    if (state?.status && state.status !== 'checking' && state.status !== 'downloading') {
      log(`update state ${state.status} latest=${state.latestVersion || '-'} error=${state.error || '-'}`);
    }
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('update:state', state);
    if (state?.status === 'available' && state.latestVersion) {
      availableUpdate = state.latestVersion;
      rebuildTrayMenu();
      // 每个版本只主动提示一次，避免每次启动都弹
      const notified = config.get().update.lastNotified;
      if (notified !== state.latestVersion) {
        config.update({ update: { lastNotified: state.latestVersion } });
        notifyUpdate(state.latestVersion);
      }
    } else if (state?.status === 'latest' || state?.status === 'idle') {
      if (availableUpdate) {
        availableUpdate = null;
        rebuildTrayMenu();
      }
    }
  });
  const scheduleUpdateCheck = () => {
    clearInterval(updateTimer);
    if (!config.get().update.autoCheck) return;
    updateTimer = setInterval(() => updater?.check(), 6 * 60 * 60 * 1000);
    if (updateTimer.unref) updateTimer.unref();
    setTimeout(() => updater?.check(), 8000);
  };
  scheduleUpdateCheck();

  // 开发/自测：无人值守跑一遍「检查 → 下载 → 安装」，用本地假 feed 验证升级链路
  if (process.env.CLOCK_AUTOTEST_UPDATE) {
    const doneFile = path.join(os.tmpdir(), 'clock-autotest-done');
    if (fs.existsSync(doneFile)) {
      log('autotest: 已执行过，跳过');
    } else {
      setTimeout(async () => {
        try {
          const checked = await updater.check({ force: true });
          log(`autotest: check ${checked.status} latest=${checked.latestVersion} error=${checked.error || "-"}`);
          if (checked.status !== 'available') return;
          const downloaded = await updater.download();
          log(`autotest: download ${downloaded.status} ${downloaded.progress}%`);
          if (downloaded.status !== 'ready') return;
          fs.writeFileSync(doneFile, new Date().toISOString());
          const result = await updater.apply();
          log(`autotest: apply ${JSON.stringify(result)}`);
          if (result.ok) {
            setTimeout(() => {
              quitting = true;
              config.flush();
              windowManager?.layout.flush?.();
              app.exit(0);
            }, 600);
          }
        } catch (err) {
          log(`autotest: failed ${err?.stack || err}`);
        }
      }, 3000);
    }
  }

  clock.on('state', (state) => {
    windowManager.broadcast('clock:state', state);
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('clock:state', state);
    if (calendarWindow?.win && !calendarWindow.win.isDestroyed()) calendarWindow.win.webContents.send('clock:state', state);
  });
  clock.start();

  config.onChange(() => {
    windowManager.sync();
    rebuildTrayMenu();
    registerShortcuts();
    pushConfig();
    scheduleUpdateCheck();
    calendarWindow?.applyLook();
    startHoverPoll();
    if (!config.get().calendar.enabled) calendarWindow?.hide();
    const anchorHidden = calendarWindow?.anchorId
      ? config.get().instances.find((i) => i.id === calendarWindow.anchorId)?.hidden
      : false;
    if (anchorHidden) calendarWindow?.hide();
  });

  app.on('activate', () => windowManager.showAll());
  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    config.flush();
    windowManager.layout.flush?.();
  });
  app.on('will-quit', () => {
    clock?.stop();
    clearInterval(updateTimer);
    clearInterval(hoverPollTimer);
  });

  screen.on('display-added', () => {
    windowManager.sync();
    pushConfig();
  });
  screen.on('display-removed', () => {
    windowManager.sync();
    pushConfig();
  });
  screen.on('display-metrics-changed', () => {
    windowManager.sync();
  });

  require('electron').powerMonitor?.on('resume', () => {
    clock.sync();
  });

  if (args.includes('--open-settings')) openSettings(argValue('settings-tab') || undefined);
  if (CAPTURE_DIR) runCapture(path.resolve(CAPTURE_DIR));
});

app.on('window-all-closed', () => {
  // 常驻托盘：关闭所有窗口也不退出
});







