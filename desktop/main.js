const { app, BrowserWindow, ipcMain, shell, screen, session, globalShortcut, dialog, Tray, Menu, protocol, desktopCapturer, powerSaveBlocker } = require('electron');
const net = require('net');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// 轻量模块（启动即用）
const { buildLoginPack, applyLoginPack } = require('./login-session-pack');
const {
  startLoginPackQrSession,
  stopLoginPackQrSession,
  fetchLoginPackEnvelopeFromUrl,
} = require('./login-pack-qr-sync');
const {
  ensureUserPluginDir,
  readLiquidGlassPluginScripts,
} = require('./liquidglass-plugins');
const secretStore = require('./secret-store');
// QQ 登录窗口的收尾判定（纯函数，单测覆盖；见 tests/qq-login-decision.test.js）
const { decideQQLoginOutcome } = require('../server/lib/qq-login-decision');
// 桌面效果层窗口（壁纸模式的新承载：主窗口不动，效果单独一张透明窗）
const { DesktopStageWindow } = require('./desktop-stage-window');

// WE 协议必须在 app ready 前注册；库实例/运行时改为按需加载
const { registerWallpaperEngineScheme } = require('./wallpaper-engine-library');
registerWallpaperEngineScheme(protocol);

// 本地音乐库协议同样必须在 app ready 前注册（installProtocol 在 whenReady 内做）
const {
  LocalMusicLibrary,
  registerLocalMusicScheme,
} = require('./local-music-library');
registerLocalMusicScheme(protocol);

const wasapiOutputRuntime = require('./wasapi-output-runtime');
wasapiOutputRuntime.registerIpc(ipcMain);

// Login Easter Egg
const { LoginEasterEggGate, LOGIN_EASTER_EGG_GATE_VERSION, LOGIN_EASTER_EGG_STATE_FILE } = require('./login-easter-egg-gate');

// 内存管理模块（缓解 WebGL context loss）
const appMemory = require('./app-memory');
const systemMemory = require('./system-memory');
// 内置歌单库（自包含，只依赖 node 内置模块）
const { BuiltInPlaylistLibrary } = require('./built-in-playlist-library');
// 悬浮小组件（Enhanced Remote Widget，MIT）：原版是官方 Folia 的主进程模组，
// 这里用自己的窗口 + IPC 重建宿主，前端零改动。见 desktop/floating-widget.js 头部说明。
const floatingWidget = require('./floating-widget');
// Folia 面板型模组宿主（homeTabs + 主进程 rpc/storage）：听歌档案走这条，
// 与 public/folia-mods 那批「歌词样式」模组分开加载。
const foliaPanelHost = require('./folia-panel-host');

// ---- 懒加载：重模块首次 IPC 时再 require / 实例化 ----
let _spotifyApiMod = null;
function spotifyApi() {
  if (!_spotifyApiMod) _spotifyApiMod = require('../spotify-api');
  return _spotifyApiMod;
}

let _qishuiLocalMod = null;
function qishuiLocal() {
  if (!_qishuiLocalMod) _qishuiLocalMod = require('./qishui-local-session-import');
  return _qishuiLocalMod;
}

let _desktopIconShapeMod = null;
function desktopIconShape() {
  if (!_desktopIconShapeMod) _desktopIconShapeMod = require('./desktop-icon-shape-runtime');
  return _desktopIconShapeMod;
}

function resolveNativeTempPath() {
  const userDataPath = app.getPath('userData');
  return (cacheSettings && cacheSettings.nativePath) || path.join(userDataPath, 'cache', 'native-helper-temp');
}

let mainWindow = null;
let localServer = null;
let mainServerPort = 0;
let mineradioApiToken = '';
let desktopLyricsWindow = null;
let desktopLyricsState = {};
let desktopLyricsUserBounds = null;
let desktopLyricsProgrammaticMove = false;
let desktopLyricsPointerCapture = false;
let desktopLyricsMouseIgnored = null;
let desktopLyricsMousePoller = null;
let desktopLyricsMousePollerBuffer = '';
let desktopLyricsHotBounds = null;
let desktopLyricsLastMiddleAt = 0;
/* 光标是否落在歌词热区 / 是否正在拖动。用主进程轮询光标位置来判断，
 * 不依赖页面收到的 mousemove（窗口默认穿透时转发事件不可靠）。 */
let desktopLyricsCursorTimer = null;
let desktopLyricsCursorInside = false;
let desktopLyricsCursorHoldUntil = 0;
let desktopLyricsDragUntil = 0;
/* 一次拖动会话内累计到的窗口位置。拖动时每一步都用它做基准，不能回读
 * getBounds()：Windows 上 setBounds 是异步生效的，回读常常还是上一步的坐标，
 * 快速拖会丢掉一半位移（表现为「拖不动 / 越拖越偏」）。 */
let desktopLyricsDragBounds = null;
/* 桌面歌词的位置不再有面板滑块（用户直接拖窗口），所以「上次拖到哪」要跨重启记住。
 * 只存比例，不存像素：换分辨率 / 换行数导致窗口尺寸变化时，位置仍然对得上。 */
let desktopLyricsAnchor = null;
let desktopLyricsAnchorLoaded = false;
let desktopLyricsAnchorSaveTimer = null;
const DESKTOP_LYRICS_ANCHOR_DEFAULT = { xRatio: 0.5, yRatio: 0.76 };
let wallpaperState = {};
let htmlFullscreenActive = false;
let windowFullscreenActive = false;
let mainWindowStateTimer = null;
const registeredGlobalHotkeys = new Map();

// Wallpaper Engine / Full Desktop Mode 实例（按需构造，见 ensure*）
let wallpaperEngineLibrary = null;
let wallpaperEngineRuntime = null;
let fullDesktopModeRuntime = null;
let desktopStageWindowRuntime = null;
let loginEasterEggGate = null;

/* 壁纸模式当前由「桌面效果层窗口」承载（desktop/desktop-stage-window.js）。
 * screen 是 ready-gated 代理，所以这个实例只能在 app ready 之后构造。 */
function ensureDesktopStageWindowRuntime() {
  if (desktopStageWindowRuntime) return desktopStageWindowRuntime;
  desktopStageWindowRuntime = new DesktopStageWindow({
    BrowserWindow,
    screen,
    preloadPath: path.join(__dirname, 'preload.js'),
    overlayUrl: () => {
      const port = mainServerPort || process.env.PORT || 3000;
      const tokenQuery = mineradioApiToken ? `&token=${encodeURIComponent(mineradioApiToken)}` : '';
      const world = desktopStageWindowRuntime && desktopStageWindowRuntime.overlayWorld === 'folia'
        ? '&stageWorld=folia'
        : '';
      return `http://127.0.0.1:${port}/?stage=1${world}${tokenQuery}&_=${overlayBootToken}`;
    },
    logger: console,
    onStatus: (status) => {
      broadcastDesktopWallpaperStatus(status).catch(() => {});
    },
  });
  desktopStageWindowRuntime.mainWindowBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    try { return mainWindow.getBounds(); } catch (_) { return null; }
  };
  return desktopStageWindowRuntime;
}

function ensureWallpaperEngineLibrary() {
  if (wallpaperEngineLibrary) return wallpaperEngineLibrary;
  const { WallpaperEngineLibrary } = require('./wallpaper-engine-library');
  // 诊断环境（无注册表访问权限）可设 MINERADIO_WE_NO_AUTODISCOVER=1 跳过 Steam 注册表发现，
  // 只用手动导入目录（wallpaper-engine-library.json 的 manualRoots）
  wallpaperEngineLibrary = new WallpaperEngineLibrary({
    userDataPath: app.getPath('userData'),
    autoDiscover: process.env.MINERADIO_WE_NO_AUTODISCOVER !== '1',
  });
  return wallpaperEngineLibrary;
}

function ensureWallpaperEngineRuntime() {
  if (wallpaperEngineRuntime) return wallpaperEngineRuntime;
  const library = ensureWallpaperEngineLibrary();
  const { WallpaperEngineRuntime } = require('./wallpaper-engine-runtime');
  const nativeTempPath = resolveNativeTempPath();
  try { fs.mkdirSync(nativeTempPath, { recursive: true }); } catch (_) {}
  wallpaperEngineRuntime = new WallpaperEngineRuntime({
    library,
    desktopCapturer,
    hostElevationProbe: systemMemory.probeProcessElevation
      ? () => systemMemory.probeProcessElevation().catch(() => false)
      : () => Promise.resolve(false),
    nativeTempPath,
  });
  return wallpaperEngineRuntime;
}

function ensureFullDesktopModeRuntime() {
  if (fullDesktopModeRuntime) return fullDesktopModeRuntime;
  const { FullDesktopModeRuntime } = require('./full-desktop-mode-runtime');
  const nativeTempPath = resolveNativeTempPath();
  try { fs.mkdirSync(nativeTempPath, { recursive: true }); } catch (_) {}
  fullDesktopModeRuntime = new FullDesktopModeRuntime({
    screen,
    platform: process.platform,
    execFileImpl: execFile,
    nativeTempPath,
    requestReconcile: () => {},
    onStatus: (status) => broadcastDesktopWallpaperStatus(status),
  });
  return fullDesktopModeRuntime;
}
let wallpaperEngineCaptureSourceId = '';
let wallpaperEngineCaptureGrant = null;
let wallpaperEngineCaptureOperation = 0;
let fullDesktopQuitDisposePending = false;
/* 「这个进程里曾经成功启动过一次吗」。
 * createWindow() 每次进来都会把 startupCompleted 重置成 false —— 这对首次启动是对的，
 * 但壁纸模式重建窗口走的是同一个函数：重建期间任何一处进程级未捕获异常，都会被当成
 * 「启动失败」，于是 reportWindowCreationFailure 销毁刚建好的窗口并 app.quit()。
 * 实测：旧渲染进程被 destroy 导致在途音频流中断 → 服务端 ERR_HTTP_HEADERS_SENT →
 * 用户点一次壁纸模式，整个播放器直接退出，窗口留下 ERR_CONNECTION_REFUSED 错误页。
 * 首次启动成功后置 true，此后「启动失败即退出」这条只对真·冷启动生效。 */
let appEverStarted = false;
const APP_PACKAGE_INFO = (() => { try { return require('../package.json'); } catch (_) { return {}; } })();
const APP_VERSION = APP_PACKAGE_INFO.version || '0.0.0';
// 内测版通道:electron-builder 的 extraMetadata.mineradio 会在打包时合并进 package.json,
// 运行时读取以让内测版在窗口标题/任务栏/快捷方式显示独立名称,与正式版隔离。
const _BETA_META = (APP_PACKAGE_INFO.mineradio) || {};
const APP_NAME = _BETA_META.runtimeName || APP_PACKAGE_INFO.productName || 'Mineradio';
const APP_USER_MODEL_ID = _BETA_META.appUserModelId || 'com.mineradio.desktop';

// 启动状态追踪：闪屏 + GPU 崩溃检测 + loadURL 重试
const STARTUP_ERROR_LOG_FILE = 'startup-error.log';
const STARTUP_STATE_FILE = 'startup-state.json';
const STARTUP_SERVER_TIMEOUT_MS = 20000;
/* cookie 解密走 safeStorage/DPAPI，杀软/系统繁忙时单次 readFn 实测可耗时 2–5s，
 * 4 个 cookie 读完会让服务启动超过 8s，进而误报 MR-BOOT-SERVER-START 并连带
 * loadURL 超时。探活窗口放宽到 30s，宁可慢启动也不要直接失败。 */
const STARTUP_HTTP_TIMEOUT_MS = 30000;
const STARTUP_NAVIGATION_TIMEOUT_MS = 20000;
const STARTUP_SHOW_WATCHDOG_MS = 3500;

let startupCompleted = false;
let startupErrorReported = false;
let localServerStartPromise = null;
let mainWindowCreatePromise = null;
let startupState = { pid: process.pid, startedAt: Date.now(), phase: 'module-loaded', events: [] };

const WINDOWED_ASPECT = 16 / 9;
const WINDOWED_SCALE = 3 / 4;
const WINDOWED_MARGIN = 32;
const MIN_WINDOWED_WIDTH = 1236;
const MIN_WINDOWED_HEIGHT = 832;
const APP_ICON_ICO = path.join(__dirname, '..', 'build', 'icon.ico');
let tray = null;
let closeBehavior = 'exit';
/* 关闭按钮（右上角 ×、Alt+F4、任务栏关闭）的行为：
 *   'exit'（默认）= 完全退出整个进程树；'tray' = 隐藏到托盘，播放继续。
 * 与 closeBehavior（最小化按钮）分开，两者互不影响。 */
let closeAction = 'exit';
let appQuitting = false;
// 强制全退出状态：关闭按钮一旦触发就不再允许任何 preventDefault / hide() 拦截。
let forceQuitting = false;
let forceExitTimer = null;
// 主窗口渲染进程崩溃时间戳（近 5 分钟内），用于崩溃风暴退避
const mainWindowCrashTimes = [];
const CACHE_SETTINGS_FILE = 'cache-settings.json';
const LYRIC_CACHE_VERSION = 1;
const LYRIC_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const LYRIC_CACHE_ENTRY_MAX_BYTES = 1024 * 1024;
const CURRENT_FX_AUTOSAVE_FILE = 'current-fx-autosave.json';
const CURRENT_FX_AUTOSAVE_MAX_BYTES = 12 * 1024 * 1024;
let cacheSettings = null;
const NETEASE_LOGIN_PARTITION = 'persist:mineradio-netease-login';
const NETEASE_LOGIN_URL = 'https://music.163.com/#/login';
const NETEASE_LOGIN_HOSTS = ['163.com', 'netease.com'];
const QQ_LOGIN_PARTITION = 'persist:mineradio-qqmusic-login';
const QQ_LOGIN_URL = 'https://y.qq.com/n/ryqq/profile';
const QQ_LOGIN_HOSTS = ['qq.com', 'qpic.cn', 'gtimg.cn'];
const KUGOU_LOGIN_PARTITION = 'persist:mineradio-kugou-login';
const KUGOU_LOGIN_URL = 'https://www.kugou.com/';
const KUGOU_LOGIN_HOSTS = ['kugou.com', 'kgimg.com'];
const SPOTIFY_LOGIN_PARTITION = 'persist:mineradio-spotify-login';
const SPOTIFY_LOGIN_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_LOGIN_HOSTS = ['spotify.com', 'spotifycdn.com'];

const CHROMIUM_PERFORMANCE_SWITCHES = [
  ['autoplay-policy', 'no-user-gesture-required'],
  ['ignore-gpu-blocklist'],
  // Chromium 129+ 起，无 GPU 环境（远程桌面会话 / 虚拟机 / 驱动被屏蔽）不再自动
  // 回退 SwiftShader 软件 WebGL，`new THREE.WebGLRenderer()` 直接 throw：
  // 主舞台靠 00-renderer-quality 的惰性桩兜住，但场景轮播只能降级成扁平列表。
  // 显式允许软件回退：有 GPU 的机器不受影响，无 GPU 的机器至少能跑轻量 3D。
  ['enable-unsafe-swiftshader'],
  ['enable-gpu-rasterization'],
  ['enable-oop-rasterization'],
  ['enable-zero-copy'],
  ['enable-accelerated-2d-canvas'],
  ['disable-background-timer-throttling'],
  ['disable-renderer-backgrounding'],
  ['disable-backgrounding-occluded-windows'],
  ['force_high_performance_gpu'],
  ['use-angle', 'd3d11'],
  // 壁纸视频默认会被提升成硬件叠加层（DirectComposition video overlay），
  // 而 backdrop-filter 的背景回读拿不到叠加层里的视频帧 —— LiquidGlass
  // 折射壁纸视频时透出来是黑的（2026-11-13 实测：玻璃区只剩置换图的环纹）。
  // 关掉视频叠加层让视频回到普通合成路径，玻璃才能采样到它；
  // 代价是少一层合成优化，对桌面音乐应用可接受（守卫见
  // tests/wallpaper-media-protocol-guard.test.js）。
  ['disable-direct-composition-video-overlays'],
  ['disable-hardware-overlays'],
  /* 壁纸模式必须关掉 Chrome 的「原生窗口遮挡计算」。
   * 窗口被 SetParent 进 WorkerW 之后，它不再是普通的顶层前台窗口，Chrome 的
   * CalculateNativeWinOcclusion 会把它判成「被别的窗口遮挡」→ 按后台页面处理 →
   * requestAnimationFrame 降到 1Hz。实测（2026-11-20，壁纸模式）：
   *   canvas 尺寸与 visibility 都正常，但 rAF 只有 1 帧/秒，画面像卡住。
   * disable-backgrounding-occluded-windows 只管「浏览器层的不遮蔽降级」，
   * 管不到 Windows 原生遮挡计算这一层，两个都得关。 */
  ['disable-features', 'CalculateNativeWinOcclusion'],
];
for (const [name, value] of CHROMIUM_PERFORMANCE_SWITCHES) {
  if (value == null) app.commandLine.appendSwitch(name);
  else app.commandLine.appendSwitch(name, value);
}
const gotSingleInstanceLock = app.requestSingleInstanceLock();

const QQ_LOGIN_COOKIE_PRIORITY = [
  'uin',
  'qqmusic_uin',
  'wxuin',
  'login_type',
  'qm_keyst',
  'qqmusic_key',
  'p_skey',
  'skey',
  'psrf_qqopenid',
  'psrf_qqunionid',
  'psrf_qqaccess_token',
  'psrf_qqrefresh_token',
  'wxopenid',
  'wxunionid',
  'wxrefresh_token',
  'wxskey',
  'p_uin',
  'ptcz',
  'RK',
];
const NETEASE_LOGIN_COOKIE_PRIORITY = [
  'MUSIC_U',
  '__csrf',
  'NMTID',
  'MUSIC_A',
  '__remember_me',
  '_ntes_nuid',
  '_ntes_nnid',
  'WEVNSM',
  'WNMCID',
  'JSESSIONID-WYYY',
];
const KUGOU_LOGIN_COOKIE_PRIORITY = [
  'KuGoo',
  'kg_mid',
  'kg_dfid',
  'KugooID',
  'userid',
  'token',
  't',
];

function findOpenPort(startPort) {
  return new Promise((resolve, reject) => {
    function tryPort(port) {
      const tester = net.createServer();

      tester.once('error', (err) => {
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
          tryPort(port + 1);
          return;
        }
        reject(err);
      });

      tester.once('listening', () => {
        tester.close(() => resolve(port));
      });

      tester.listen(port, '127.0.0.1');
    }

    tryPort(startPort);
  });
}

function startupDelay(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(delayMs) || 0)));
}

function withStartupTimeout(promise, timeoutMs, label, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { if (typeof onTimeout === 'function') onTimeout(); } catch (_) {}
      const error = new Error(`${label || 'startup operation'} timed out after ${timeoutMs}ms`);
      error.code = 'MINERADIO_STARTUP_TIMEOUT';
      reject(error);
    }, Math.max(1000, Number(timeoutMs) || 1000));
    Promise.resolve(promise).then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitForServer(server, timeoutMs = STARTUP_SERVER_TIMEOUT_MS) {
  if (!server || server.listening) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      server.removeListener('listening', onListening);
      server.removeListener('error', onError);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onListening = () => finish();
    const onError = (error) => finish(error);
    const timer = setTimeout(() => {
      const error = new Error(`waitForServer timed out after ${timeoutMs}ms`);
      error.code = 'MINERADIO_SERVER_TIMEOUT';
      finish(error);
    }, Math.max(1000, Number(timeoutMs) || STARTUP_SERVER_TIMEOUT_MS));
    server.once('listening', onListening);
    server.once('error', onError);
  });
}

function waitForLocalHttpReady(port, timeoutMs = STARTUP_HTTP_TIMEOUT_MS) {
  const deadline = Date.now() + Math.max(1500, Number(timeoutMs) || STARTUP_HTTP_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRequest = null;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (activeRequest) {
        try { activeRequest.destroy(); } catch (_) {}
        activeRequest = null;
      }
      if (error) reject(error);
      else resolve();
    };
    const probe = () => {
      if (settled) return;
      if (Date.now() >= deadline) {
        const error = new Error(`local HTTP server did not become ready within ${timeoutMs}ms`);
        error.code = 'MINERADIO_HTTP_TIMEOUT';
        finish(error);
        return;
      }
      activeRequest = http.get({ host: '127.0.0.1', port, path: '/', timeout: 1200 }, (response) => {
        response.resume();
        activeRequest = null;
        if (response.statusCode >= 200 && response.statusCode < 500) {
          finish();
          return;
        }
        setTimeout(probe, 160);
      });
      activeRequest.once('timeout', () => activeRequest && activeRequest.destroy(new Error('HTTP probe timeout')));
      activeRequest.once('error', () => {
        activeRequest = null;
        setTimeout(probe, 160);
      });
    };
    probe();
  });
}

function sendWindowState(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('desktop-window-state', getWindowState(win));
}

function sendGlobalHotkeyAction(action) {
  if (!mainWindow || mainWindow.isDestroyed() || !action) return;
  mainWindow.webContents.send('mineradio-global-hotkey', { action });
}

function unregisterMineradioGlobalHotkeys() {
  for (const accelerator of registeredGlobalHotkeys.keys()) {
    try { globalShortcut.unregister(accelerator); } catch (e) {}
  }
  registeredGlobalHotkeys.clear();
}

function configureMineradioGlobalHotkeys(bindings = []) {
  unregisterMineradioGlobalHotkeys();
  const results = [];
  const seen = new Set();
  for (const item of Array.isArray(bindings) ? bindings : []) {
    const action = item && String(item.action || '').trim();
    const accelerator = item && String(item.accelerator || '').trim();
    if (!action || !accelerator || seen.has(accelerator)) continue;
    seen.add(accelerator);
    let registered = false;
    try {
      registered = globalShortcut.register(accelerator, () => sendGlobalHotkeyAction(action));
    } catch (error) {
      registered = false;
    }
    if (registered) {
      registeredGlobalHotkeys.set(accelerator, action);
      results.push({ action, accelerator, ok: true });
    } else {
      results.push({
        action,
        accelerator,
        ok: false,
        conflict: {
          sourceName: '系统 / 其他软件',
          sourceIcon: 'warning',
          reason: '该组合键已被占用或被系统保留',
        },
      });
    }
  }
  return { ok: true, results };
}

function scheduleWindowStateSend(win, delay = 80) {
  if (!win || win.isDestroyed()) return;
  if (mainWindowStateTimer) clearTimeout(mainWindowStateTimer);
  mainWindowStateTimer = setTimeout(() => {
    mainWindowStateTimer = null;
    sendWindowState(win);
  }, delay);
}

function rectsOverlapOnY(a, b) {
  if (!a || !b) return false;
  const aTop = Number(a.y) || 0;
  const bTop = Number(b.y) || 0;
  const aBottom = aTop + (Number(a.height) || 0);
  const bBottom = bTop + (Number(b.height) || 0);
  return aBottom > bTop && bBottom > aTop;
}

function getDisplayState(win) {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  const display = win && !win.isDestroyed()
    ? screen.getDisplayMatching(win.getBounds())
    : primary;
  const bounds = display && display.bounds ? display.bounds : primary.bounds;
  const displayId = display && display.id;
  const primaryId = primary && primary.id;
  const edgeTolerance = 2;
  const hasDisplayOnLeft = displays.some((candidate) => {
    if (!candidate || candidate.id === displayId || !candidate.bounds) return false;
    return rectsOverlapOnY(bounds, candidate.bounds)
      && Math.abs((candidate.bounds.x + candidate.bounds.width) - bounds.x) <= edgeTolerance;
  });
  const hasDisplayOnRight = displays.some((candidate) => {
    if (!candidate || candidate.id === displayId || !candidate.bounds) return false;
    return rectsOverlapOnY(bounds, candidate.bounds)
      && Math.abs((bounds.x + bounds.width) - candidate.bounds.x) <= edgeTolerance;
  });
  return {
    displayId,
    primaryDisplayId: primaryId,
    isPrimaryDisplay: !!(display && primary && display.id === primary.id),
    hasDisplayOnLeft,
    hasDisplayOnRight,
    displayBounds: bounds ? {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    } : null,
  };
}

/* 壁纸模式是否开着。
 * 现在它只是「桌面上多了一张透明效果层窗口」，主窗口状态完全不受影响，
 * 所以 win.isVisible() 一直是可信的 —— 这段判据只剩托盘/状态用。 */
function wallpaperAttachedForState() {
  try {
    return !!(desktopStageWindowRuntime
      && typeof desktopStageWindowRuntime.getStatus === 'function'
      && desktopStageWindowRuntime.getStatus('state').enabled === true);
  } catch (_) {
    return false;
  }
}

function getWindowState(win) {
  if (!win || win.isDestroyed()) return {
    isMaximized: false,
    isNativeFullScreen: false,
    isHtmlFullScreen: false,
    isWindowFullScreen: false,
    isFullScreen: false,
    isMinimized: false,
    isVisible: false,
    isFocused: false,
    isPrimaryDisplay: true,
    hasDisplayOnLeft: false,
    hasDisplayOnRight: false,
    displayBounds: null,
  };
  return {
    isMaximized: win.isMaximized(),
    isNativeFullScreen: win.isFullScreen(),
    isHtmlFullScreen: htmlFullscreenActive,
    isWindowFullScreen: windowFullscreenActive,
    isFullScreen: win.isFullScreen() || htmlFullscreenActive || windowFullscreenActive,
    isMinimized: win.isMinimized(),
    isVisible: win.isVisible(),
    isFocused: win.isFocused(),
    ...getDisplayState(win),
  };
}

function getSenderWindow(event) {
  return BrowserWindow.fromWebContents(event.sender);
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  sendWindowState(mainWindow);
  return true;
}
function normalizeCloseBehavior(value) {
  return value === 'tray' ? 'tray' : 'exit';
}
function normalizeCloseAction(value) {
  return value === 'tray' ? 'tray' : 'exit';
}
function createOrUpdateTray() {
  if (process.platform !== 'win32' && process.platform !== 'linux') return;
  if (tray) {
    try { tray.destroy(); } catch (_) {}
    tray = null;
  }
  try {
    tray = new Tray(APP_ICON_ICO);
    tray.setToolTip(APP_NAME);
    /* 壁纸模式不再动主窗口（效果是单独的桌面层），所以托盘左键就是普通的「显示窗口」。 */
    const trayPrimaryAction = () => { focusMainWindow(); };
    tray.on('click', trayPrimaryAction);
    tray.on('double-click', trayPrimaryAction);
    const send = (code) => {
      // 这里是模块作用域，没有 `win` 这个标识符（曾是 ReferenceError，
      // 导致托盘的播放/暂停、上一首、下一首三个菜单项全部失效）。
      const target = mainWindow;
      if (target && !target.isDestroyed()) {
        try { target.webContents.executeJavaScript(code, true); } catch (_) {}
      }
    };
    const menu = Menu.buildFromTemplate([
      /* 「显示」就是普通显示：主窗口从未被改写过，不需要先退出壁纸模式。 */
      { label: '显示 ' + APP_NAME, click: () => trayPrimaryAction() },
      ...(wallpaperAttachedForState()
        ? [
            { type: 'separator' },
            { label: '退出壁纸模式', click: () => { disableFullDesktopMode('tray-exit-wallpaper').catch(() => {}); } },
          ]
        : []),
      { type: 'separator' },
      { label: '播放 / 暂停', click: () => send('if(typeof togglePlay==="function")togglePlay();') },
      { label: '上一首', click: () => send('if(typeof prevTrack==="function")prevTrack();') },
      { label: '下一首', click: () => send('if(typeof nextTrack==="function")nextTrack();') },
      { type: 'separator' },
      { label: '退出', click: () => forceExitApp('tray-menu-exit') }
    ]);
    tray.setContextMenu(menu);
  } catch (e) {
    console.warn('[Tray] create failed', e);
  }
}
function destroyTray() {
  if (tray) {
    try { tray.destroy(); } catch (_) {}
    tray = null;
  }
}
/* ===== 缓存目录可配置（保守策略：默认路径= userData，不改变现状）===== */
function cacheSettingsConfigPath() {
  /* 不能用 app.getPath('userData')：setPath('cache') 之后它被篡改成
   * <cacheRoot>\chromium\<APP_NAME>（见下方 _REAL_APP_DATA 处的注释），
   * set-settings 的写盘会落进 Chromium 缓存目录里，而重启时 readCacheSettings
   * 在 setPath 之前从真实 userData 读 —— 读不到就回退默认。
   * 症状：更改目录当场生效、重启弹回原路径（cache-settings.json 全盘找不到）。 */
  return path.join(_STABLE_USER_DATA, CACHE_SETTINGS_FILE);
}
/* 必须在任何 setPath('cache') 之前捕获：Electron 的 setPath('cache', X) 会把
 * appData 篡改成 X、userData 篡改成 X/<APP_NAME>（Windows 实测，见 3838 行注释）。 */
const _REAL_APP_DATA = app.getPath('appData');
const _STABLE_USER_DATA = path.join(_REAL_APP_DATA, APP_NAME);
function defaultCacheRootPath() {
  return path.join(app.getPath('userData'), 'cache');
}
function normalizeCacheRootPath(value) {
  value = String(value || '').trim();
  if (!value) return defaultCacheRootPath();
  try {
    return path.resolve(value);
  } catch (_) {
    return defaultCacheRootPath();
  }
}
function normalizeCacheSettings(value) {
  value = value && typeof value === 'object' ? value : {};
  const rootPath = normalizeCacheRootPath(value.rootPath);
  return {
    version: 1,
    rootPath: rootPath,
    lyricsPath: path.join(rootPath, 'lyrics'),
    chromiumPath: path.join(rootPath, 'chromium'),
    beatmapsPath: path.join(rootPath, 'beatmaps'),
    updatesPath: path.join(rootPath, 'updates'),
    wallpaperPath: path.join(rootPath, 'wallpaper'),
    nativePath: path.join(rootPath, 'native-helper-temp')
  };
}
function chromiumSessionDataPath(settings) {
  return path.join(settings.chromiumPath, APP_NAME);
}
function readCacheSettings() {
  try {
    const raw = fs.readFileSync(cacheSettingsConfigPath(), 'utf8');
    return normalizeCacheSettings(JSON.parse(raw));
  } catch (_) {}
  /* 一次性迁移：修复前 set-settings 的写盘落进了 setPath('cache') 篡改出来的
   * <默认cache>\chromium\<APP_NAME>\ 目录（重启后 readCacheSettings 永远读不到它，
   * 路径就弹回默认）。把那里残留的配置搬回稳定位置，用户的最后一次选择不丢。 */
  try {
    const legacy = path.join(defaultCacheRootPath(), 'chromium', APP_NAME, CACHE_SETTINGS_FILE);
    const legacySettings = normalizeCacheSettings(JSON.parse(fs.readFileSync(legacy, 'utf8')));
    if (legacySettings.rootPath !== defaultCacheRootPath()) {
      writeCacheSettings(legacySettings);
      console.log('[CacheSettings] migrated legacy cache-settings from', legacy, '->', legacySettings.rootPath);
      return legacySettings;
    }
  } catch (_) {}
  return normalizeCacheSettings(null);
}

/* ===== 改缓存目录时带上界面设置 =====
 * 界面设置（desktopLyrics*、classicLyric*、音量、首页网格……）都存在 Chromium profile
 * 的 localStorage 里，换缓存根就等于换一个空 profile → 设置全回默认（默认 profile
 * 实测 111 个键）。
 *
 * 试过「跨 profile 复制 leveldb」并实测无效：复制过去的 Local Storage/000003.log
 * 与源文件字节完全一致、键名都在，但 Chromium 打开后只读到应用新建的 11 个键，
 * 迁来的设置一个都没读到（2026-11-22 实测）。所以改走渲染进程的 API：
 *   ① 改目录时把 localStorage 全量导出成快照文件（此时页面还活着，读得到）；
 *   ② 下次启动，服务端返回 index.html 时把快照注入 __MINERADIO_SETTINGS_SNAPSHOT__；
 *   ③ index.html 的 head 内联脚本在任何模块读设置之前写回 localStorage；
 *   ④ 页面写回成功后回调 consume，主进程删除快照（一次性，避免盖掉用户新改的值）。 */
const CACHE_SETTINGS_SNAPSHOT_FILE = 'cache-settings-snapshot.json';
function cacheSettingsSnapshotPath() {
  return path.join(_STABLE_USER_DATA, CACHE_SETTINGS_SNAPSHOT_FILE);
}
function writeSettingsSnapshot(values) {
  try {
    if (!values || typeof values !== 'object') return false;
    const clean = {};
    let count = 0;
    for (const key of Object.keys(values)) {
      if (!key || key.length > 256) continue;
      const value = values[key];
      if (value == null) continue;
      const text = String(value);
      if (text.length > 256 * 1024) continue;
      clean[key] = text;
      count += 1;
      if (count >= 2000) break;
    }
    if (!count) return false;
    fs.mkdirSync(_STABLE_USER_DATA, { recursive: true });
    const tmp = cacheSettingsSnapshotPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, origin: 'local', savedAt: Date.now(), values: clean }), 'utf8');
    fs.renameSync(tmp, cacheSettingsSnapshotPath());
    console.log('[CacheSettings] settings snapshot saved, keys:', count);
    return true;
  } catch (e) {
    console.warn('[CacheSettings] settings snapshot write failed:', e && e.message || e);
    return false;
  }
}
function consumeSettingsSnapshot() {
  try {
    if (fs.existsSync(cacheSettingsSnapshotPath())) fs.unlinkSync(cacheSettingsSnapshotPath());
    return true;
  } catch (_) {
    return false;
  }
}
/* ===== 登录凭据的加密密钥也要跟着缓存目录走 =====
 * cookie 文件（.cookie/.kugou-cookie/…）存在稳定路径，但它是用 safeStorage 加密的，
 * 而 Electron 在 Windows 上把 OS 加密密钥放在 Chromium profile 的 `Local State`
 * 里（os_crypt）。换缓存根 = 换 profile = 换密钥 → 旧 cookie 全部解不开，
 * 表现是「登录全没了」，而文件明明还在（2026-11-22 实测：.kugou-cookie 427 字节，
 * 解密后 len=0）。
 * 所以改目录时把 Local State 一并快照，下次启动在 Chromium 打开新 profile 之前写回去。 */
const CACHE_LOCAL_STATE_SNAPSHOT_FILE = 'cache-local-state.snapshot';
function localStateSnapshotPath() {
  return path.join(_STABLE_USER_DATA, CACHE_LOCAL_STATE_SNAPSHOT_FILE);
}
function profileLocalStatePath(settings) {
  try {
    if (!settings || !settings.chromiumPath) return '';
    return path.join(settings.chromiumPath, APP_NAME, 'Local State');
  } catch (_) {
    return '';
  }
}
function snapshotProfileLocalState(settings) {
  try {
    const src = profileLocalStatePath(settings);
    if (!src || !fs.existsSync(src)) return false;
    fs.mkdirSync(_STABLE_USER_DATA, { recursive: true });
    fs.copyFileSync(src, localStateSnapshotPath());
    console.log('[CacheSettings] profile Local State snapshot saved (keeps logins decryptable):', src);
    return true;
  } catch (e) {
    console.warn('[CacheSettings] Local State snapshot failed:', e && e.message || e);
    return false;
  }
}
/* 在 setPath('cache') 之前调用：把旧 profile 的 Local State 放到新 profile 根，
 * 使新会话沿用同一把 OS 加密密钥，旧 cookie 继续可解。 */
function applyProfileLocalStateSnapshot(settings) {
  try {
    const snap = localStateSnapshotPath();
    if (!fs.existsSync(snap)) return false;
    const dst = profileLocalStatePath(settings);
    if (!dst) return false;
    /* 目标已经有 Local State 就不覆盖：那说明新 profile 已经自己加密过东西
     * （用户在新目录登录过 / 写过 cookie）。用旧密钥盖上去会让**新**凭据失效，
     * 比不迁移更糟。快照无论用不用都删掉，避免反复参与后续启动。 */
    if (fs.existsSync(dst)) {
      try { fs.unlinkSync(snap); } catch (_) {}
      console.log('[CacheSettings] Local State snapshot skipped: target profile already has one (keeping the newer key)');
      return false;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(snap, dst);
    fs.unlinkSync(snap);
    console.log('[CacheSettings] profile Local State restored into the new cache profile:', dst);
    return true;
  } catch (e) {
    console.warn('[CacheSettings] Local State restore failed:', e && e.message || e);
    return false;
  }
}
function writeCacheSettings(settings) {
  try {
    const tmp = cacheSettingsConfigPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
    fs.renameSync(tmp, cacheSettingsConfigPath());
    return true;
  } catch (e) {
    console.warn('[CacheSettings] write failed', e);
    return false;
  }
}
/* 改目录时把旧目录里「值得保留」的缓存搬进新目录：
 *   - beatmaps（节奏分析）：重新分析耗时，最值得保留；
 *   - lyrics（歌词/译文）：重新拉取要走网络，顺手搬；
 *   - chromium（封面/网络/音频分片）：纯浏览器缓存，不搬——会连带 200MB+ 垃圾一起复制。
 * 逐文件复制、目标已存在则跳过（不动新目录里可能已写的新文件），全程吞错不阻塞改目录。
 * 返回 { copied, skipped, failed } 供前端提示。 */
async function migrateCacheDirectory(fromSettings, toSettings) {
  const result = { copied: 0, skipped: 0, failed: 0 };
  const pairs = [
    { from: fromSettings.beatmapsPath, to: toSettings.beatmapsPath },
    { from: fromSettings.lyricsPath, to: toSettings.lyricsPath }
  ];
  for (const pair of pairs) {
    let entries;
    try { entries = await fs.promises.readdir(pair.from, { withFileTypes: true }); }
    catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const src = path.join(pair.from, entry.name);
      const dst = path.join(pair.to, entry.name);
      try {
        await fs.promises.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
        result.copied += 1;
      } catch (e) {
        /* COPYFILE_EXCL：目标已存在 = 跳过；其它错误计入 failed。 */
        result[e.code === 'EEXIST' ? 'skipped' : 'failed'] += 1;
      }
    }
  }
  return result;
}

function ensureCacheDirectories(settings) {
  const dirs = [settings.rootPath, settings.lyricsPath, settings.chromiumPath, settings.beatmapsPath, settings.updatesPath, settings.wallpaperPath, settings.nativePath];
  for (const dir of dirs) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
      console.warn('[CacheSettings] mkdir failed for', dir, e);
    }
  }
  return settings;
}
function directoryUsageBytes(directory) {
  return new Promise((resolve) => {
    if (!directory) { resolve(0); return; }
    let total = 0;
    let pending = 0;
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(total); } };
    const settleOne = () => { pending -= 1; if (pending === 0) finish(); };
    // 全部用异步 IO：缓存目录可达数千文件，statSync 会把主进程事件循环切成
    // 数百段碎片（期间窗口拖动、桌面歌词 IPC 都被顶住）。
    const walk = (dir) => {
      pending += 1;
      fs.readdir(dir, { withFileTypes: true }, (err, entries) => {
        if (!err && entries && entries.length) {
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walk(full);
            } else {
              pending += 1;
              fs.stat(full, (statErr, stat) => {
                if (!statErr && stat && stat.isFile()) total += stat.size;
                settleOne();
              });
            }
          }
        }
        settleOne();
      });
    };
    walk(directory);
  });
}
async function cacheSettingsSnapshot() {
  const settings = cacheSettings || normalizeCacheSettings(null);
  const [lyricsBytes, chromiumBytes, beatmapsBytes, updatesBytes, wallpaperBytes] = await Promise.all([
    directoryUsageBytes(settings.lyricsPath),
    directoryUsageBytes(settings.chromiumPath),
    directoryUsageBytes(settings.beatmapsPath),
    directoryUsageBytes(settings.updatesPath),
    directoryUsageBytes(settings.wallpaperPath)
  ]);
  return {
    ok: true,
    settings: {
      rootPath: settings.rootPath,
      lyricsPath: settings.lyricsPath,
      chromiumPath: settings.chromiumPath,
      beatmapsPath: settings.beatmapsPath,
      updatesPath: settings.updatesPath,
      wallpaperPath: settings.wallpaperPath,
      nativePath: settings.nativePath
    },
    usage: {
      lyricsBytes, chromiumBytes, beatmapsBytes, updatesBytes, wallpaperBytes,
      totalManagedBytes: lyricsBytes + chromiumBytes + beatmapsBytes + updatesBytes + wallpaperBytes
    }
  };
}

/* ===== 歌词缓存 ===== */
function lyricCacheFilePath(key) {
  const digest = crypto.createHash('sha256').update(String(key || '')).digest('hex');
  return path.join(cacheSettings.lyricsPath, `${digest}.json`);
}

async function pruneLyricCache() {
  let entries = [];
  try {
    entries = await fs.promises.readdir(cacheSettings.lyricsPath, { withFileTypes: true });
  } catch (_) {
    return;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/i.test(entry.name)) continue;
    const file = path.join(cacheSettings.lyricsPath, entry.name);
    try {
      const stat = await fs.promises.stat(file);
      files.push({ file, size: Math.max(0, Number(stat.size) || 0), time: Number(stat.mtimeMs) || 0 });
    } catch (_) { }
  }
  let total = files.reduce((sum, item) => sum + item.size, 0);
  files.sort((a, b) => a.time - b.time);
  for (const item of files) {
    if (total <= LYRIC_CACHE_MAX_BYTES) break;
    try {
      await fs.promises.unlink(item.file);
      total -= item.size;
    } catch (_) { }
  }
}

/* ===== FX 自动保存 ===== */
function getCurrentFxAutosavePath() {
  return path.join(app.getPath('userData'), CURRENT_FX_AUTOSAVE_FILE);
}

function readCurrentFxAutosaveFile() {
  try {
    const file = getCurrentFxAutosavePath();
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file);
    if (!stat || stat.size <= 0 || stat.size > CURRENT_FX_AUTOSAVE_MAX_BYTES) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const payload = JSON.parse(raw);
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch (e) {
    console.warn('[FxAutosave] read skipped:', e.message);
    return null;
  }
}

function writeCurrentFxAutosaveFile(payload) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, error: 'INVALID_AUTOSAVE_PAYLOAD' };
    }
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, 'utf8') > CURRENT_FX_AUTOSAVE_MAX_BYTES) {
      return { ok: false, error: 'AUTOSAVE_PAYLOAD_TOO_LARGE' };
    }
    const file = getCurrentFxAutosavePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    console.warn('[FxAutosave] write failed:', e.message);
    return { ok: false, error: e.message || 'AUTOSAVE_WRITE_FAILED' };
  }
}

/* ===== 导出登录 Cookie ===== */
function loginCookieExportMeta(provider) {
  const key = String(provider || '').toLowerCase();
  const userData = app.getPath('userData');
  const entries = {
    netease: { label: '网易云音乐', files: [process.env.COOKIE_FILE, path.join(userData, '.cookie')] },
    qq: { label: 'QQ音乐', files: [process.env.QQ_COOKIE_FILE, path.join(userData, '.qq-cookie')] },
    kugou: { label: '酷狗音乐', files: [process.env.KUGOU_COOKIE_FILE, path.join(userData, '.kugou-cookie')] },
    qishui: { label: '汽水音乐', files: [process.env.QISHUI_COOKIE_FILE, path.join(userData, '.qishui-cookie'), process.env.QISHUI_TOKEN_FILE, path.join(userData, '.qishui-token')] },
    spotify: { label: 'Spotify', files: [process.env.SPOTIFY_TOKEN_FILE, path.join(userData, '.spotify-token.json')] },
  };
  return entries[key] || null;
}

/* ===== GPU 诊断 ===== */
async function getGpuDiagnostics() {
  const status = (() => {
    try { return app.getGPUFeatureStatus(); } catch (e) { return { error: e.message || String(e) }; }
  })();
  let basicInfo = null;
  try {
    basicInfo = await app.getGPUInfo('basic');
  } catch (e) {
    basicInfo = { error: e.message || String(e) };
  }
  return {
    status,
    basicInfo,
    switches: {
      safeGpuRasterization: true,
      ignoreGpuBlocklist: process.env.MINERADIO_IGNORE_GPU_BLOCKLIST === '1',
      forceHighPerformanceGpu: process.env.MINERADIO_FORCE_HIGH_PERFORMANCE_GPU === '1',
      angle: 'd3d11',
    },
  };
}

function ensureMainWindowInsideDisplay(win) {
  if (!win || win.isDestroyed()) return;
  try {
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    if (!display) return;
    const workArea = display.workArea;
    let { x, y, width, height } = bounds;
    if (width > workArea.width) width = workArea.width;
    if (height > workArea.height) height = workArea.height;
    if (x < workArea.x || x + width > workArea.x + workArea.width) x = workArea.x + Math.max(0, (workArea.width - width) / 2);
    if (y < workArea.y || y + height > workArea.y + workArea.height) y = workArea.y + Math.max(0, (workArea.height - height) / 2);
    win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
  } catch (_) {}
}

/* ===== 界面缩放（设置 → 通用 → 窗口）=====
 * 用 webContents.setZoomFactor 缩放主窗，而不是给 body 加 CSS zoom：
 *   · Chromium 的 zoom 会同步缩小 CSS 视口（innerWidth 变小），绝对定位、
 *     媒体查询、canvas 尺寸都跟着走，JS 侧不用改一行；
 *   · CSS zoom 只改绘制，WebGL 画布与指针坐标的换算会错位。
 * 注意：setZoomFactor 之后**不能**再 setZoomLevel(0) —— 那等于把缩放重置回 100%。
 * 落盘走 _STABLE_USER_DATA：setPath('cache') 会把 app.getPath('userData') 篡改成
 * 缓存目录，用它存偏好会随缓存目录搬家（见 cache-settings.json 那次的教训）。 */
const UI_ZOOM_FILE = 'ui-zoom.json';
const UI_ZOOM_MIN = 0.9;
const UI_ZOOM_MAX = 1.2;
let uiZoomFactor = 1;
let uiZoomLoaded = false;

function normalizeUiZoom(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  const rounded = Math.round(n * 100) / 100;
  return Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, rounded));
}
function uiZoomPath() {
  return path.join(_STABLE_USER_DATA, UI_ZOOM_FILE);
}
function loadUiZoom() {
  if (uiZoomLoaded) return uiZoomFactor;
  uiZoomLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(uiZoomPath(), 'utf8')) || {};
    uiZoomFactor = normalizeUiZoom(raw.factor);
  } catch (_) {
    uiZoomFactor = 1;
  }
  return uiZoomFactor;
}
function saveUiZoom() {
  try {
    fs.mkdirSync(_STABLE_USER_DATA, { recursive: true });
    const file = uiZoomPath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, factor: uiZoomFactor }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) { }
}
function applyMainWindowZoom(win) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.setZoomFactor(loadUiZoom()); } catch (_) { }
}
/* 注意：登录窗 / 桌面歌词 / 小组件都是独立的 webContents，不继承主窗 zoom；
 * 以前那个「每次显示都把主窗缩放打回 1」的 resetMainWindowZoom 已删除 ——
 * 留着只会和用户设置互相打架。 */

function getUpdateDownloadDir() {
  if (cacheSettings && cacheSettings.updatesPath) return cacheSettings.updatesPath;
  return path.join(app.getPath('userData'), 'updates');
}

function shouldEnsureDesktopShortcut() {
  if (process.platform !== 'win32') return false;
  if (process.env.MINERADIO_NO_DESKTOP_SHORTCUT === '1') return false;
  return app.isPackaged || process.env.MINERADIO_CREATE_DESKTOP_SHORTCUT === '1';
}

function ensureDesktopShortcut() {
  if (!shouldEnsureDesktopShortcut()) return { ok: false, skipped: true };
  try {
    const shortcutPath = path.join(app.getPath('desktop'), `${APP_NAME}.lnk`);
    const target = process.execPath;
    const shortcut = {
      target,
      cwd: path.dirname(target),
      args: '',
      description: 'Mineradio desktop music player',
      icon: fs.existsSync(APP_ICON_ICO) ? APP_ICON_ICO : target,
      iconIndex: 0,
      appUserModelId: APP_USER_MODEL_ID,
    };

    if (fs.existsSync(shortcutPath) && shell.readShortcutLink) {
      try {
        const existing = shell.readShortcutLink(shortcutPath);
        if (existing && path.resolve(existing.target || '') === path.resolve(target) && String(existing.args || '') === '') {
          return { ok: true, path: shortcutPath, existing: true };
        }
      } catch (_) {}
      shell.writeShortcutLink(shortcutPath, 'replace', shortcut);
    } else {
      shell.writeShortcutLink(shortcutPath, 'create', shortcut);
    }
    return { ok: true, path: shortcutPath, created: true };
  } catch (e) {
    console.warn('Desktop shortcut creation skipped:', e.message);
    return { ok: false, error: e.message || 'DESKTOP_SHORTCUT_FAILED' };
  }
}

function parseCookieHeader(cookieText) {
  const out = {};
  String(cookieText || '').split(';').forEach((part) => {
    const raw = String(part || '').trim();
    if (!raw) return;
    const idx = raw.indexOf('=');
    if (idx <= 0) return;
    out[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  });
  return out;
}

function qqCookieHasLogin(cookieText) {
  const obj = parseCookieHeader(cookieText);
  const rawUin = Number(obj.login_type) === 2
    ? (obj.wxuin || obj.uin || obj.p_uin || '')
    : (obj.uin || obj.qqmusic_uin || obj.wxuin || obj.p_uin || '');
  const uin = String(rawUin).replace(/\D/g, '');
  const musicKey = obj.qm_keyst || obj.qqmusic_key || obj.music_key || obj.p_skey || obj.skey ||
    obj.psrf_qqaccess_token || obj.psrf_qqrefresh_token || obj.wxrefresh_token || obj.wxskey || '';
  return !!(uin && musicKey);
}

function qqCookieHasPlaybackLogin(cookieText) {
  const obj = parseCookieHeader(cookieText);
  const rawUin = Number(obj.login_type) === 2
    ? (obj.wxuin || obj.uin || obj.p_uin || '')
    : (obj.uin || obj.qqmusic_uin || obj.wxuin || obj.p_uin || '');
  const uin = String(rawUin).replace(/\D/g, '');
  const playbackKey = obj.qm_keyst || obj.qqmusic_key || obj.music_key || obj.wxskey || '';
  return !!(uin && playbackKey);
}

function neteaseCookieHasLogin(cookieText) {
  const obj = parseCookieHeader(cookieText);
  return !!obj.MUSIC_U;
}

function kugouCookieHasLogin(cookieText) {
  const obj = parseCookieHeader(cookieText);
  const userId = String(obj.userid || obj.KugooID || obj.kugou_id || '').replace(/\D/g, '');
  const authToken = obj.token || obj.KuGoo || obj.t || '';
  return !!(userId && authToken);
}

function isQQCookieDomain(domain) {
  const normalized = String(domain || '').replace(/^\./, '').toLowerCase();
  return normalized === 'qq.com' || normalized.endsWith('.qq.com') || normalized.endsWith('qqmusic.qq.com');
}

function isNeteaseCookieDomain(domain) {
  const normalized = String(domain || '').replace(/^\./, '').toLowerCase();
  return normalized === '163.com' || normalized.endsWith('.163.com') ||
    normalized === 'music.163.com' || normalized.endsWith('.music.163.com') ||
    normalized === 'netease.com' || normalized.endsWith('.netease.com');
}

function isKugouCookieDomain(domain) {
  const normalized = String(domain || '').replace(/^\./, '').toLowerCase();
  return normalized === 'kugou.com' || normalized.endsWith('.kugou.com') ||
    normalized === 'kgimg.com' || normalized.endsWith('.kgimg.com');
}

function cookieIsExpired(cookie) {
  if (!cookie) return true;
  if (cookie.session) return false;
  const exp = Number(cookie.expirationDate);
  if (!Number.isFinite(exp) || exp <= 0) return false;
  return (exp * 1000) <= Date.now();
}

function qqLoginCookieDomainScore(domain) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase();
  if (d === 'y.qq.com') return 300;
  if (d.endsWith('y.qq.com')) return 260;
  if (d === 'qq.com') return 120;
  if (d.endsWith('qq.com')) return 80;
  return 10;
}

function qqLoginCookieCandidateScore(cookie) {
  if (!cookie || !cookie.name || !isQQCookieDomain(cookie.domain) || cookieIsExpired(cookie)) return -1;
  let score = qqLoginCookieDomainScore(cookie.domain);
  const priority = QQ_LOGIN_COOKIE_PRIORITY.indexOf(cookie.name);
  if (priority >= 0) score += (QQ_LOGIN_COOKIE_PRIORITY.length - priority);
  const exp = Number(cookie.expirationDate);
  if (Number.isFinite(exp) && exp > 0) {
    score += Math.min(40, Math.max(0, Math.floor((exp * 1000 - Date.now()) / 86400000)));
  }
  if (cookie.secure) score += 1;
  return score;
}

function buildCookieHeaderFor(cookies, isAllowedDomain, priority) {
  const picked = new Map();
  (cookies || []).forEach((cookie) => {
    if (!cookie || !cookie.name || !isAllowedDomain(cookie.domain)) return;
    picked.set(cookie.name, cookie.value || '');
  });

  const ordered = [];
  (priority || []).forEach((name) => {
    if (picked.has(name)) {
      ordered.push([name, picked.get(name)]);
      picked.delete(name);
    }
  });
  picked.forEach((value, name) => ordered.push([name, value]));

  return ordered
    .filter(([name, value]) => name && value != null && String(value) !== '')
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function buildCookieHeader(cookies) {
  const best = new Map();
  (cookies || []).forEach((cookie) => {
    if (!cookie || !cookie.name || !isQQCookieDomain(cookie.domain)) return;
    if (cookieIsExpired(cookie)) return;
    const score = qqLoginCookieCandidateScore(cookie);
    if (score < 0) return;
    const prev = best.get(cookie.name);
    if (!prev || score > prev.score) {
      best.set(cookie.name, { score, value: cookie.value || '' });
    }
  });

  const ordered = [];
  QQ_LOGIN_COOKIE_PRIORITY.forEach((name) => {
    if (best.has(name)) {
      ordered.push([name, best.get(name).value]);
      best.delete(name);
    }
  });
  best.forEach((entry, name) => ordered.push([name, entry.value]));

  return ordered
    .filter(([name, value]) => name && value != null && String(value) !== '')
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

async function readQQLoginCookieHeader(cookieSession) {
  const cookies = await cookieSession.cookies.get({});
  return buildCookieHeader(cookies);
}

async function readNeteaseLoginCookieHeader(cookieSession) {
  const cookies = await cookieSession.cookies.get({});
  return buildCookieHeaderFor(cookies, isNeteaseCookieDomain, NETEASE_LOGIN_COOKIE_PRIORITY);
}

async function readKugouLoginCookieHeader(cookieSession) {
  const cookies = await cookieSession.cookies.get({});
  return buildCookieHeaderFor(cookies, isKugouCookieDomain, KUGOU_LOGIN_COOKIE_PRIORITY);
}

function parseHttpUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isTrustedLoginUrl(value, allowedHosts) {
  const parsed = parseHttpUrl(value);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some(function (allowedHost) {
    const root = String(allowedHost).toLowerCase().replace(/\.$/, '');
    return host === root || host.endsWith('.' + root);
  });
}

function openExternalHttpUrl(value) {
  const parsed = parseHttpUrl(value);
  if (parsed) shell.openExternal(parsed.href).catch(() => {});
}

function guardLoginWindowNavigation(loginWindow, allowedHosts, onRedirect) {
  const webContents = loginWindow.webContents;
  const handleNavigation = (url, event) => {
    if (onRedirect && onRedirect(url, event)) return;
    if (isTrustedLoginUrl(url, allowedHosts)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    openExternalHttpUrl(url);
  };

  webContents.on('will-navigate', (event, url) => handleNavigation(url, event));
  webContents.on('will-redirect', (event, url) => handleNavigation(url, event));
  webContents.setWindowOpenHandler(({ url }) => {
    if (onRedirect && onRedirect(url)) return { action: 'deny' };
    if (isTrustedLoginUrl(url, allowedHosts)) {
      loginWindow.loadURL(url).catch((e) => console.warn('Login popup navigation failed:', e.message));
    } else {
      openExternalHttpUrl(url);
    }
    return { action: 'deny' };
  });
}

async function openNeteaseMusicLoginWindow(owner) {
  const cookieSession = session.fromPartition(NETEASE_LOGIN_PARTITION);
  const initialCookie = await readNeteaseLoginCookieHeader(cookieSession);
  if (neteaseCookieHasLogin(initialCookie)) return { ok: true, cookie: initialCookie, reused: true };

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;

    const loginWindow = new BrowserWindow({
      width: 940,
      height: 760,
      minWidth: 780,
      minHeight: 580,
      parent: owner && !owner.isDestroyed() ? owner : undefined,
      modal: false,
      show: false,
      autoHideMenuBar: true,
      title: '网易云音乐登录',
      backgroundColor: '#111111',
      icon: APP_ICON_ICO,
      webPreferences: {
        partition: NETEASE_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const finish = async (result) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.close();
      }
      resolve(result);
    };

    const checkCookies = async () => {
      try {
        const cookie = await readNeteaseLoginCookieHeader(cookieSession);
        if (neteaseCookieHasLogin(cookie)) {
          finish({ ok: true, cookie });
        }
      } catch (e) {
        console.warn('Netease login cookie check failed:', e.message);
      }
    };

    guardLoginWindowNavigation(loginWindow, NETEASE_LOGIN_HOSTS);

    loginWindow.webContents.on('did-finish-load', () => {
      checkCookies();
      loginWindow.webContents.executeJavaScript(`
        setTimeout(() => {
          const docs = [document];
          document.querySelectorAll('iframe').forEach((frame) => {
            try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch (_) {}
          });
          for (const doc of docs) {
            const nodes = Array.from(doc.querySelectorAll('a, button, span, div'));
            const loginNode = nodes.find((node) => {
              const text = (node.textContent || '').trim();
              if (!/登录|立即登录/.test(text)) return false;
              const rect = node.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            if (loginNode) { loginNode.click(); return true; }
          }
          return false;
        }, 900);
      `, true).catch(() => {});
    });

    loginWindow.on('ready-to-show', () => loginWindow.show());
    loginWindow.on('closed', async () => {
      if (settled) return;
      settled = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      try {
        const cookie = await readNeteaseLoginCookieHeader(cookieSession);
        resolve(neteaseCookieHasLogin(cookie)
          ? { ok: true, cookie }
          : { ok: false, cancelled: true, message: '网易云登录窗口已关闭' });
      } catch (e) {
        resolve({ ok: false, error: e.message || '网易云登录窗口已关闭' });
      }
    });

    pollTimer = setInterval(checkCookies, 1200);
    loginWindow.loadURL(NETEASE_LOGIN_URL).catch((e) => finish({ ok: false, error: e.message }));
  });
}

async function openQQMusicLoginWindow(owner, options) {
  options = options || {};
  const cookieSession = session.fromPartition(QQ_LOGIN_PARTITION);
  if (options.forceReauth) {
    try {
      await cookieSession.clearStorageData({
        storages: ['cookies', 'localstorage', 'indexdb', 'shadercache', 'websql', 'serviceworkers', 'cachestorage'],
      });
    } catch (e) {
      console.warn('QQ forceReauth clearStorageData failed:', e.message);
    }
  }
  const initialCookie = await readQQLoginCookieHeader(cookieSession);
  if (!options.forceReauth && qqCookieHasPlaybackLogin(initialCookie)) {
    return { ok: true, cookie: initialCookie, reused: true };
  }

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let warmupStarted = false;
    // 播放态 key（qm_keyst）要等播放页补发；记下 warmup 时间，超宽限仍没有就按 partial 收尾，
    // 否则 Promise 永不 resolve → QQ 音乐窗口停在 player 页、Mineradio 登录弹窗也不退。
    let warmupAt = 0;

    const loginWindow = new BrowserWindow({
      width: 900,
      height: 720,
      minWidth: 760,
      minHeight: 560,
      parent: owner && !owner.isDestroyed() ? owner : undefined,
      modal: false,
      show: false,
      autoHideMenuBar: true,
      title: options.forceReauth ? 'QQ 音乐重新登录' : 'QQ 音乐登录',
      backgroundColor: '#111111',
      icon: APP_ICON_ICO,
      webPreferences: {
        partition: QQ_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const finish = async (result) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.close();
      }
      resolve(result);
    };

    const checkCookies = async () => {
      try {
        const cookie = await readQQLoginCookieHeader(cookieSession);
        const decision = decideQQLoginOutcome({
          hasPlaybackKey: qqCookieHasPlaybackLogin(cookie),
          hasLogin: qqCookieHasLogin(cookie),
          warmupStarted,
          warmupAt,
          now: Date.now(),
        });
        if (decision === 'done') {
          finish({ ok: true, cookie });
          return;
        }
        if (decision === 'warmup') {
          warmupStarted = true;
          warmupAt = Date.now();
          setTimeout(() => {
            if (!settled && loginWindow && !loginWindow.isDestroyed()) {
              loginWindow.loadURL('https://y.qq.com/n/ryqq/player').catch((e) => console.warn('QQ login warmup navigation failed:', e.message));
            }
          }, 900);
          return;
        }
        if (decision === 'partial') {
          console.log('[QQLogin] playback key not issued within grace; resolving partial');
          finish({
            ok: true,
            cookie,
            partial: true,
            playbackReady: false,
            message: 'QQ 账号已登录，但播放态凭据（qm_keyst）未下发：播放授权不完整，部分需登录的接口可能不可用。可稍后在账号面板重新登录续期。',
          });
        }
      } catch (e) {
        console.warn('QQ login cookie check failed:', e.message);
      }
    };

    guardLoginWindowNavigation(loginWindow, QQ_LOGIN_HOSTS);

    loginWindow.webContents.on('did-finish-load', () => {
      checkCookies();
      loginWindow.webContents.executeJavaScript(`
        setTimeout(() => {
          const nodes = Array.from(document.querySelectorAll('a, button, span, div'));
          const loginNode = nodes.find((node) => {
            const text = (node.textContent || '').trim();
            if (!/登录|登陆/.test(text)) return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
          if (loginNode) loginNode.click();
        }, 700);
      `, true).catch(() => {});
    });

    loginWindow.on('ready-to-show', () => loginWindow.show());
    loginWindow.on('closed', async () => {
      if (settled) return;
      settled = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      try {
        const cookie = await readQQLoginCookieHeader(cookieSession);
        if (qqCookieHasPlaybackLogin(cookie)) {
          resolve({ ok: true, cookie });
        } else if (qqCookieHasLogin(cookie)) {
          resolve({ ok: true, cookie, partial: true });
        } else {
          resolve({ ok: false, cancelled: true, message: 'QQ 登录窗口已关闭' });
        }
      } catch (e) {
        resolve({ ok: false, error: e.message || 'QQ 登录窗口已关闭' });
      }
    });

    pollTimer = setInterval(checkCookies, 1200);
    loginWindow.loadURL(QQ_LOGIN_URL).catch((e) => finish({ ok: false, error: e.message }));
  });
}

async function openKugouMusicLoginWindow(owner) {
  const cookieSession = session.fromPartition(KUGOU_LOGIN_PARTITION);
  await clearKugouMusicLoginSession();

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;

    const loginWindow = new BrowserWindow({
      width: 920,
      height: 720,
      minWidth: 760,
      minHeight: 560,
      parent: owner && !owner.isDestroyed() ? owner : undefined,
      modal: false,
      show: false,
      autoHideMenuBar: true,
      title: 'Kugou Music Login',
      backgroundColor: '#111111',
      icon: APP_ICON_ICO,
      webPreferences: {
        partition: KUGOU_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const finish = async (result) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.close();
      }
      resolve(result);
    };

    const windowGone = () => settled || !loginWindow || loginWindow.isDestroyed();
    const startPolling = (fn) => {
      // 统一的轮询入口：窗口已经关掉/流程已结束时绝不启动定时器。
      if (windowGone()) return false;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(fn, 1200);
      return true;
    };
    const stopPolling = () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };

    const checkCookies = async () => {
      if (windowGone()) { stopPolling(); return; }
      try {
        const cookie = await readKugouLoginCookieHeader(cookieSession);
        if (kugouCookieHasLogin(cookie)) {
          finish({ ok: true, cookie });
        }
      } catch (e) {
        if (!windowGone()) console.warn('Kugou login cookie check failed:', e.message);
      }
    };

    const localJson = (pathname) => new Promise((ok, fail) => {
      const port = mainServerPort || Number(process.env.PORT) || 3000;
      const headers = mineradioApiToken ? { 'X-Mineradio-Token': mineradioApiToken } : {};
      const req = http.get(`http://127.0.0.1:${port}${pathname}`, { headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try {
            const data = body ? JSON.parse(body) : {};
            if (res.statusCode >= 400) {
              const err = new Error(data.message || data.error || `HTTP_${res.statusCode}`);
              err.data = data;
              fail(err);
              return;
            }
            ok(data);
          } catch (e) {
            fail(e);
          }
        });
      });
      req.setTimeout(12000, () => req.destroy(new Error('Kugou login request timeout')));
      req.on('error', fail);
    });

    const startKugouQrLogin = async () => {
      try {
        const qr = await localJson('/api/kugou/login/qr/key?t=' + Date.now());
        // QR key 请求在途时用户可能已经关窗；不在每个 await 之后检查的话，
        // 后面仍会 setInterval 出一个永远不停的 1.2s 轮询。
        if (windowGone()) return;
        const key = qr && (qr.key || qr.qrcode);
        if (!key || !qr.url) throw new Error('Kugou QR login URL missing');
        await loginWindow.loadURL(qr.url);
        if (windowGone()) return;
        const pollLogin = async () => {
          if (windowGone()) { stopPolling(); return; }
          try {
            const data = await localJson('/api/kugou/login/qr/check?key=' + encodeURIComponent(key) + '&t=' + Date.now());
            if (windowGone()) { stopPolling(); return; }
            if (data && data.code === 803 && data.loggedIn) {
              finish(Object.assign({ ok: true }, data));
            } else if (data && data.code === 800) {
              finish({ ok: false, error: data.message || 'Kugou QR expired, please try again' });
            }
          } catch (e) {
            if (!windowGone()) console.warn('Kugou QR login check failed:', e.message);
          }
        };
        if (startPolling(pollLogin)) pollLogin();
      } catch (e) {
        if (windowGone()) return;
        console.warn('Kugou QR login failed, falling back to web home:', e.message);
        if (startPolling(checkCookies)) {
          loginWindow.loadURL(KUGOU_LOGIN_URL).catch((err) => finish({ ok: false, error: err.message }));
        }
      }
    };

    guardLoginWindowNavigation(loginWindow, KUGOU_LOGIN_HOSTS);

    loginWindow.webContents.on('did-finish-load', () => {
      checkCookies();
      loginWindow.webContents.executeJavaScript(`
        setTimeout(() => {
          const nodes = Array.from(document.querySelectorAll('a, button, span, div'));
          const loginNode = nodes.find((node) => {
            const text = (node.textContent || '').trim();
            if (!/登录|登陆|立即登录/.test(text)) return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
          if (loginNode) loginNode.click();
        }, 700);
      `, true).catch(() => {});
    });

    loginWindow.on('ready-to-show', () => loginWindow.show());
    loginWindow.on('closed', async () => {
      if (settled) return;
      // 关键：QR key 请求 / loadURL 在途时关窗，这里必须先把流程标记为结束，
      // 否则 startKugouQrLogin 的 await 返回后仍会启动一个永不停止的轮询。
      settled = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      try {
        const cookie = await readKugouLoginCookieHeader(cookieSession);
        resolve(kugouCookieHasLogin(cookie)
          ? { ok: true, cookie }
          : { ok: false, cancelled: true, message: 'Kugou login window closed' });
      } catch (e) {
        resolve({ ok: false, error: e.message || 'Kugou login window closed' });
      }
    });

    startKugouQrLogin();
  });
}

async function clearQQMusicLoginSession() {
  const cookieSession = session.fromPartition(QQ_LOGIN_PARTITION);
  await cookieSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage'],
  });
  return { ok: true };
}

async function clearNeteaseMusicLoginSession() {
  const cookieSession = session.fromPartition(NETEASE_LOGIN_PARTITION);
  await cookieSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage'],
  });
  return { ok: true };
}

async function clearKugouMusicLoginSession() {
  const cookieSession = session.fromPartition(KUGOU_LOGIN_PARTITION);
  await cookieSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage'],
  });
  return { ok: true };
}

function getWindowedBounds(win) {
  const display = win && !win.isDestroyed()
    ? screen.getDisplayMatching(win.getBounds())
    : screen.getPrimaryDisplay();
  const area = display.workArea;
  const basis = display.bounds || area;
  const maxWidth = Math.max(640, area.width - WINDOWED_MARGIN);
  const maxHeight = Math.max(360, area.height - WINDOWED_MARGIN);

  let width = Math.round(basis.width * WINDOWED_SCALE);
  let height = Math.round(width / WINDOWED_ASPECT);
  const scaledHeight = Math.round(basis.height * WINDOWED_SCALE);

  if (height > scaledHeight) {
    height = scaledHeight;
    width = Math.round(height * WINDOWED_ASPECT);
  }

  if (width < MIN_WINDOWED_WIDTH && maxWidth >= MIN_WINDOWED_WIDTH && maxHeight >= MIN_WINDOWED_HEIGHT) {
    width = MIN_WINDOWED_WIDTH;
    height = MIN_WINDOWED_HEIGHT;
  }

  if (width > maxWidth) {
    width = maxWidth;
    height = Math.round(width / WINDOWED_ASPECT);
  }
  if (height > maxHeight) {
    height = maxHeight;
    width = Math.round(height * WINDOWED_ASPECT);
  }

  width = Math.round(width);
  height = Math.round(height);

  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

function applyWindowedBounds(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMaximized()) win.unmaximize();
  win.setMinimumSize(MIN_WINDOWED_WIDTH, MIN_WINDOWED_HEIGHT);
  win.setBounds(getWindowedBounds(win), false);
  sendWindowState(win);
}

function exitFullscreenToWindow(win) {
  if (!win || win.isDestroyed()) return;
  windowFullscreenActive = false;

  if (!win.isFullScreen()) {
    applyWindowedBounds(win);
    return;
  }

  let applied = false;
  const applyOnce = () => {
    if (applied || !win || win.isDestroyed() || win.isFullScreen()) return;
    applied = true;
    applyWindowedBounds(win);
  };

  win.once('leave-full-screen', () => setTimeout(applyOnce, 50));
  win.setFullScreen(false);
  setTimeout(applyOnce, 500);
}

function toggleFullscreen(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isFullScreen() || windowFullscreenActive) {
    exitFullscreenToWindow(win);
    return;
  }
  windowFullscreenActive = true;
  win.setFullScreen(true);
  sendWindowState(win);
}

// 每次启动用一个一次性 token 作查询串：覆盖层页面（桌面歌词 / 壁纸）改版后，
// 即使 Chromium 磁盘缓存里还留着旧条目也一定会拿新的一份。
const overlayBootToken = 'b' + Date.now().toString(36);
function overlayUrl(page) {
  const port = mainServerPort || process.env.PORT || 3000;
  const sep = String(page).indexOf('?') >= 0 ? '&' : '?';
  return `http://127.0.0.1:${port}/${page}${sep}_=${overlayBootToken}`;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function desktopLyricsAnchorPath() {
  return path.join(app.getPath('userData'), 'desktop-lyrics-anchor.json');
}

function loadDesktopLyricsAnchor() {
  if (desktopLyricsAnchorLoaded) return desktopLyricsAnchor || DESKTOP_LYRICS_ANCHOR_DEFAULT;
  desktopLyricsAnchorLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(desktopLyricsAnchorPath(), 'utf8')) || {};
    desktopLyricsAnchor = {
      xRatio: clampNumber(parsed.xRatio, 0, 1, DESKTOP_LYRICS_ANCHOR_DEFAULT.xRatio),
      yRatio: clampNumber(parsed.yRatio, 0, 1, DESKTOP_LYRICS_ANCHOR_DEFAULT.yRatio),
    };
  } catch (_) {
    desktopLyricsAnchor = null;
  }
  return desktopLyricsAnchor || DESKTOP_LYRICS_ANCHOR_DEFAULT;
}

function saveDesktopLyricsAnchor(anchor) {
  if (!anchor) return;
  desktopLyricsAnchor = anchor;
  desktopLyricsAnchorLoaded = true;
  if (desktopLyricsAnchorSaveTimer) clearTimeout(desktopLyricsAnchorSaveTimer);
  desktopLyricsAnchorSaveTimer = setTimeout(() => {
    desktopLyricsAnchorSaveTimer = null;
    try {
      const file = desktopLyricsAnchorPath();
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...desktopLyricsAnchor }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (_) {}
  }, 400);
  if (desktopLyricsAnchorSaveTimer.unref) desktopLyricsAnchorSaveTimer.unref();
}

/* 退出前把防抖中的锚点立刻落盘（400ms 防抖 + unref 会让最后一段拖动丢掉）。 */
function flushDesktopLyricsAnchor() {
  if (!desktopLyricsAnchorSaveTimer) return;
  clearTimeout(desktopLyricsAnchorSaveTimer);
  desktopLyricsAnchorSaveTimer = null;
  try {
    const file = desktopLyricsAnchorPath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...desktopLyricsAnchor }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {}
}

function desktopLyricsAnchorFromBounds(bounds) {
  if (!bounds) return null;
  const area = screen.getDisplayMatching(bounds).bounds;
  const travel = Math.max(1, area.width - bounds.width);
  return {
    xRatio: clampNumber((bounds.x - area.x) / travel, 0, 1, DESKTOP_LYRICS_ANCHOR_DEFAULT.xRatio),
    yRatio: clampNumber((bounds.y + bounds.height / 2 - area.y) / Math.max(1, area.height), 0, 1, DESKTOP_LYRICS_ANCHOR_DEFAULT.yRatio),
  };
}

function desktopLyricsDefaultBounds(payload = desktopLyricsState) {
  const display = desktopLyricsUserBounds
    ? screen.getDisplayMatching(desktopLyricsUserBounds)
    : screen.getPrimaryDisplay();
  const bounds = display.bounds;
  // 面板里的「高度 / 左右」两个滑块已移除（歌词窗口可以直接拖），位置改由
  // 用户上次拖动留下的锚点比例决定；没拖过就是「水平居中、屏幕下方 3/4 处」。
  const anchor = loadDesktopLyricsAnchor();
  const xRatio = anchor.xRatio;
  const yRatio = anchor.yRatio;
  // 多行歌词要更高的窗口：行数变化时窗口跟着长高，否则 7/10 行会被裁掉。
  // 多行窗口不小于单行窗口的高度，避免切到 3 行时整块反而缩水。
  const lines = Math.max(1, Math.min(10, Math.round(Number(payload.lineCount) || 1)));
  // 窗口留得太宽会让整块歌词显得离屏幕边缘太远，0.62 在「一行放得下」和「能拖开」之间取平衡。
  const width = Math.round(Math.min(Math.max(820, bounds.width * 0.62), bounds.width - 96));
  const singleLineHeight = Math.round(Math.min(Math.max(340, bounds.height * 0.38), 560, bounds.height - 96));
  const height = lines <= 1
    ? singleLineHeight
    : Math.round(Math.min(Math.max(singleLineHeight, 150 + lines * 68), 880, bounds.height - 96));
  return {
    // x 用「可移动行程」而不是窗口中心来定位：窗口比屏幕窄不了多少，
    // 若按中心定位，比例一大半会被 constrain 裁掉。这样 0.5 正好居中，0 贴左、1 贴右。
    x: Math.round(bounds.x + Math.max(0, bounds.width - width) * xRatio),
    y: Math.round(bounds.y + bounds.height * yRatio - height / 2),
    width,
    height,
  };
}

/* 只有「行数」变了才需要重算窗口尺寸；位置一律沿用用户的锚点，不再回弹到默认点。
 * （之前的 x / y 比例滑块已经删除，这两个字段不会再出现。） */
function desktopLyricsLayoutChanged(previous, payload, next) {
  const has = (key) => Object.prototype.hasOwnProperty.call(payload || {}, key);
  if (has('lineCount')
    && Math.round(Number(next.lineCount) || 1) !== Math.round(Number(previous.lineCount) || 1)) return true;
  return false;
}

function constrainDesktopLyricsBounds(bounds) {
  const display = screen.getDisplayMatching(bounds);
  const area = display.bounds;
  const next = {
    ...bounds,
    width: Math.round(Math.min(Math.max(320, bounds.width), area.width)),
    height: Math.round(Math.min(Math.max(180, bounds.height), area.height)),
  };
  const maxX = area.x + Math.max(0, area.width - next.width);
  const maxY = area.y + Math.max(0, area.height - next.height);
  next.x = Math.round(clampNumber(next.x, area.x, maxX, area.x));
  next.y = Math.round(clampNumber(next.y, area.y, maxY, area.y));
  return next;
}

function setDesktopLyricsBounds(bounds) {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
  const nextBounds = constrainDesktopLyricsBounds(bounds);
  const currentBounds = desktopLyricsWindow.getBounds();
  if (
    currentBounds.x === nextBounds.x
    && currentBounds.y === nextBounds.y
    && currentBounds.width === nextBounds.width
    && currentBounds.height === nextBounds.height
  ) {
    return;
  }
  desktopLyricsProgrammaticMove = true;
  desktopLyricsWindow.setBounds(nextBounds, false);
  setTimeout(() => {
    desktopLyricsProgrammaticMove = false;
  }, 120);
}

function rememberDesktopLyricsBounds() {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed() || desktopLyricsProgrammaticMove) return;
  /* 拖动中的位置由 applyDesktopLyricsDrag 直接记录（Windows 上 getBounds() 常常还是
   * 上一步的旧坐标），这里再回读一次反而会把「拖到哪」写回旧值。 */
  if (Date.now() < desktopLyricsDragUntil) return;
  desktopLyricsUserBounds = desktopLyricsWindow.getBounds();
  // 顺手把「拖到哪」落盘，下次启动直接回到这个位置（对应面板里的「保留上次设置」）
  saveDesktopLyricsAnchor(desktopLyricsAnchorFromBounds(desktopLyricsUserBounds));
}

function applyDesktopLyricsMouseBehavior() {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
  const locked = desktopLyricsState.clickThrough !== false;
  const shouldIgnore = locked || !desktopLyricsPointerCapture;
  if (desktopLyricsMouseIgnored === shouldIgnore) return;
  desktopLyricsMouseIgnored = shouldIgnore;
  desktopLyricsWindow.setIgnoreMouseEvents(shouldIgnore, { forward: true });
}

function desktopLyricsHotBoundsOnScreen() {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return null;
  const winBounds = desktopLyricsWindow.getBounds();
  const rel = desktopLyricsHotBounds;
  if (!rel) return winBounds;
  return {
    x: winBounds.x + rel.left,
    y: winBounds.y + rel.top,
    width: Math.max(1, rel.right - rel.left),
    height: Math.max(1, rel.bottom - rel.top),
  };
}

function pointInBounds(point, bounds) {
  if (!point || !bounds) return false;
  return point.x >= bounds.x
    && point.x <= bounds.x + bounds.width
    && point.y >= bounds.y
    && point.y <= bounds.y + bounds.height;
}

/* 光标是不是压在歌词上。用主进程自己问系统要光标坐标，而不是等页面报 mousemove：
 * 窗口为了不挡住桌面，默认是 setIgnoreMouseEvents(true)；穿透状态下能否收到转发的
 * mousemove 依赖平台实现，一旦收不到，页面就永远打不开 pointer capture，
 * 用户看到的就是「歌词怎么拖都不动」。这里改成主进程判定，链路不再靠事件转发。 */
function desktopLyricsCursorOverStage() {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return false;
  const area = desktopLyricsHotBoundsOnScreen();
  if (!area) return false;
  return pointInBounds(screen.getCursorScreenPoint(), area);
}

function syncDesktopLyricsCursorCapture() {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
  const inside = desktopLyricsCursorOverStage();
  const dragging = Date.now() < desktopLyricsDragUntil;
  desktopLyricsCursorInside = inside;
  /* 迟滞：光标刚离开热区不要立刻恢复穿透。穿透开关每翻一次，Chromium 都会重建
   * 鼠标命中状态（并补发合成事件），翻得太勤会把正在进行的拖动打断。 */
  if (inside) desktopLyricsCursorHoldUntil = Date.now() + 600;
  const holdOpen = Date.now() < desktopLyricsCursorHoldUntil;
  if (desktopLyricsState.clickThrough !== false) {
    desktopLyricsPointerCapture = false;
  } else if (inside || holdOpen || dragging) {
    // 光标在歌词上 / 刚离开不久 / 正在拖：窗口必须能收到鼠标，否则按不下去也拖不连贯
    desktopLyricsPointerCapture = true;
  } else {
    desktopLyricsPointerCapture = false;
  }
  applyDesktopLyricsMouseBehavior();
}

function startDesktopLyricsCursorWatcher() {
  if (desktopLyricsCursorTimer) return;
  desktopLyricsCursorTimer = setInterval(syncDesktopLyricsCursorCapture, 90);
  if (desktopLyricsCursorTimer.unref) desktopLyricsCursorTimer.unref();
}

function stopDesktopLyricsCursorWatcher() {
  if (!desktopLyricsCursorTimer) return;
  clearInterval(desktopLyricsCursorTimer);
  desktopLyricsCursorTimer = null;
  desktopLyricsCursorInside = false;
}

function handleDesktopLyricsGlobalMiddleClick() {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
  if (!desktopLyricsState.enabled) return;
  const now = Date.now();
  if (now - desktopLyricsLastMiddleAt < 260) return;
  const point = screen.getCursorScreenPoint();
  if (!pointInBounds(point, desktopLyricsHotBoundsOnScreen())) return;
  desktopLyricsLastMiddleAt = now;
  const nextLocked = desktopLyricsState.clickThrough === false;
  desktopLyricsState = { ...desktopLyricsState, clickThrough: nextLocked };
  desktopLyricsPointerCapture = !nextLocked;
  applyDesktopLyricsMouseBehavior();
  broadcastDesktopLyricsLockState();
}

function startDesktopLyricsMousePoller() {
  if (process.platform !== 'win32' || desktopLyricsMousePoller) return;
  const script = `
$ErrorActionPreference = "SilentlyContinue"
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MineradioMousePoll {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}
"@
$prev = $false
while ($true) {
  $down = (([MineradioMousePoll]::GetAsyncKeyState(4) -band 0x8000) -ne 0)
  if ($down -and -not $prev) {
    [Console]::Out.WriteLine("MMB")
    [Console]::Out.Flush()
  }
  $prev = $down
  Start-Sleep -Milliseconds 24
}
`;
  try {
    const poller = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    desktopLyricsMousePoller = poller;
    poller.stdout.on('data', (chunk) => {
      // 旧进程还没死透时的输出不能污染新进程的缓冲区。
      if (desktopLyricsMousePoller !== poller) return;
      desktopLyricsMousePollerBuffer += chunk.toString('utf8');
      const lines = desktopLyricsMousePollerBuffer.split(/\r?\n/);
      desktopLyricsMousePollerBuffer = lines.pop() || '';
      lines.forEach((line) => {
        if (line.trim() === 'MMB') handleDesktopLyricsGlobalMiddleClick();
      });
    });
    const clearPollerRef = () => {
      // stop→start 竞态：kill() 后不等待 exit 就把全局引用置 null，
      // 旧进程晚到的 exit 会把「新」child 的引用清掉，导致新 powershell
      // 失去引用、后续再也 kill 不掉。只清理自己这份引用。
      if (desktopLyricsMousePoller !== poller) return;
      desktopLyricsMousePoller = null;
      desktopLyricsMousePollerBuffer = '';
    };
    poller.on('exit', clearPollerRef);
    poller.on('error', clearPollerRef);
  } catch (e) {
    desktopLyricsMousePoller = null;
    desktopLyricsMousePollerBuffer = '';
  }
}

function stopDesktopLyricsMousePoller() {
  if (!desktopLyricsMousePoller) return;
  try {
    desktopLyricsMousePoller.kill();
  } catch (e) {}
  desktopLyricsMousePoller = null;
  desktopLyricsMousePollerBuffer = '';
}

function broadcastDesktopLyricsLockState() {
  const locked = desktopLyricsState.clickThrough !== false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('mineradio-desktop-lyrics-lock-state', { locked });
  }
  sendDesktopLyricsState();
}

function broadcastDesktopLyricsEnabledState(enabled) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('mineradio-desktop-lyrics-enabled-state', { enabled: !!enabled });
  }
}

function positionDesktopLyricsWindow(payload = desktopLyricsState, options = {}) {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
  const desired = desktopLyricsDefaultBounds(payload);
  if (desktopLyricsUserBounds && !options.force) {
    /* 用户拖过窗口：水平和宽度听他的，但高度必须按「当前行数」重算。
     * 否则切到 10 行后窗口还是单行高度，整块会被压成一排 16px 的蚂蚁。 */
    const manual = desktopLyricsUserBounds;
    const centerY = manual.y + manual.height / 2;
    setDesktopLyricsBounds({
      x: manual.x,
      y: Math.round(centerY - desired.height / 2),
      width: manual.width,
      height: desired.height,
    });
  } else {
    setDesktopLyricsBounds(desired);
  }
  /* 透明度统一由页面 body 应用（desktop-lyrics.html 里 body.style.opacity）。
   * 这里不要再 setOpacity：两边同时设会让实际透明度变成平方（0.5 → 0.25）。 */
}

/* desktopLyricsState 是「累积合并」的：一旦某次 payload 带了 beatMap，这张图就会
 * 一直留在状态里。如果每条状态都全量发，页面那边每次都要 unpack + 排序并把节拍
 * 脉冲清零（实测相机数组每帧换新引用、pulseDrive 归零），IPC 也会从 KB 级涨到
 * 几十~几百 KB。所以 beatMap 只在「本次更新的 payload 明确携带」时下发；
 * 窗口刚加载完时补一条带图的全量，避免新页面永远等不到图。 */
function desktopLyricsBeatMapSnapshot() {
  const out = { beatMapKey: desktopLyricsState.beatMapKey || '' };
  if (Object.prototype.hasOwnProperty.call(desktopLyricsState, 'beatMap')) {
    out.beatMap = desktopLyricsState.beatMap;
  }
  return out;
}

function sendDesktopLyricsState(updatePayload) {
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
  const contents = desktopLyricsWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  const nextState = Object.assign({}, desktopLyricsState, updatePayload || {});
  if (!updatePayload || !Object.prototype.hasOwnProperty.call(updatePayload, 'beatMap')) {
    delete nextState.beatMap;
  }
  try {
    contents.send('mineradio-desktop-lyrics-state', nextState);
  } catch (e) {
    console.warn('Desktop lyrics state send failed:', e.message);
  }
}

function createDesktopLyricsWindow(payload = {}) {
  const previousAnchor = { lineCount: desktopLyricsState.lineCount };
  desktopLyricsState = { ...desktopLyricsState, ...payload, enabled: true };
  const layoutChanged = desktopLyricsLayoutChanged(previousAnchor, payload, desktopLyricsState);
  if (layoutChanged) desktopLyricsUserBounds = null;
  if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed()) {
    /* 只有「行数变了」才重排窗口。状态推送每秒好几次，如果每次都 setBounds，
     * 正在拖动的手感会被打断（而且 userBounds 可能还没跟上，窗口会被拽回起点）。 */
    if (layoutChanged) {
      positionDesktopLyricsWindow(desktopLyricsState, { force: true });
    }
    applyDesktopLyricsMouseBehavior();
    sendDesktopLyricsState(payload);
    return desktopLyricsWindow;
  }

  desktopLyricsWindow = new BrowserWindow({
    width: 920,
    height: 190,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    focusable: false,
    skipTaskbar: true,
    // Windows 上 skipTaskbar 只是一次性的 ITaskbarList::DeleteTab，不写 WS_EX_TOOLWINDOW。
    // 本窗口 show:false 创建、随后 showInactive()/setAlwaysOnTop()/setIgnoreMouseEvents()，
    // 任务栏会重新登记这个无 owner 的顶层窗口 —— 实测会出现「Mineradio」和
    // 「Mineradio Desktop Lyrics」两个任务栏缩略图。type:'toolbar' 是 Electron 在 Windows
    // 上唯一支持的窗口类型，会在建窗时加上 Windows 原生尊重的 WS_EX_TOOLWINDOW，
    // 任务栏/Alt+Tab 都不再收录；已验证置顶、透明、鼠标穿透、opacity 全部不受影响。
    ...(process.platform === 'win32' ? { type: 'toolbar' } : {}),
    show: false,
    title: 'Mineradio Desktop Lyrics',
    webPreferences: {
      preload: path.join(__dirname, 'overlay-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  try {
    desktopLyricsWindow.setAlwaysOnTop(true, 'screen-saver');
    desktopLyricsWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch (e) {
    console.warn('Desktop lyrics topmost setup skipped:', e.message);
  }
  startDesktopLyricsMousePoller();
  startDesktopLyricsCursorWatcher();
  applyDesktopLyricsMouseBehavior();
  positionDesktopLyricsWindow(desktopLyricsState, { force: layoutChanged || !desktopLyricsUserBounds });
  desktopLyricsWindow.once('ready-to-show', () => {
    if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return;
    desktopLyricsWindow.showInactive();
    // 新页面必须收到一次带图的初始状态（后续状态为省带宽不再带 beatMap）
    sendDesktopLyricsState(desktopLyricsBeatMapSnapshot());
  });
  desktopLyricsWindow.webContents.once('did-finish-load', () => {
    sendDesktopLyricsState(desktopLyricsBeatMapSnapshot());
  });
  /* closed 是异步事件：关掉再立刻打开时，新窗口可能已经接管了全局引用。
   * 这里只处理「自己仍是当前窗口」的情况，否则会把新窗口的引用清成 null
   * （新窗口从此既关不掉也不再收状态）。 */
  const createdLyricsWindow = desktopLyricsWindow;
  desktopLyricsWindow.on('closed', () => {
    if (desktopLyricsWindow !== createdLyricsWindow) return;
    // 与 closeDesktopLyricsWindow() 保持一致：窗口以任何路径销毁都要停掉
    // 常驻的 powershell 轮询子进程，否则会留下一个每 24ms 唤醒的孤儿进程。
    stopDesktopLyricsMousePoller();
    stopDesktopLyricsCursorWatcher();
    desktopLyricsWindow = null;
    desktopLyricsMouseIgnored = null;
    desktopLyricsDragBounds = null;
    desktopLyricsHotBounds = null;
    /* 窗口被外部销毁（渲染进程崩溃 / OOM / 系统强制关闭）时必须把状态一起复位：
     * 否则面板开关还显示「开」、桌面却什么都没有，而 update 分支只合并状态、
     * 不会重建窗口，用户只能手动关再开。正常关闭走 closeDesktopLyricsWindow()，
     * 那里已经先把 enabled 置成 false 并把引用清空，不会再走到这里。 */
    if (desktopLyricsState.enabled) {
      desktopLyricsState = { ...desktopLyricsState, enabled: false };
      desktopLyricsPointerCapture = false;
      broadcastDesktopLyricsEnabledState(false);
    }
  });
  desktopLyricsWindow.on('moved', rememberDesktopLyricsBounds);
  desktopLyricsWindow.loadURL(overlayUrl('desktop-lyrics.html')).catch((e) => {
    console.warn('Desktop lyrics load failed:', e.message);
    /* 加载失败时 ready-to-show 不会触发，窗口永远不显示；不能留下「面板显示开、桌面没东西」的假状态。 */
    try { closeDesktopLyricsWindow(); } catch (_) {}
    broadcastDesktopLyricsEnabledState(false);
  });
  return desktopLyricsWindow;
}

function closeDesktopLyricsWindow() {
  desktopLyricsState = { ...desktopLyricsState, enabled: false };
  desktopLyricsPointerCapture = false;
  desktopLyricsMouseIgnored = null;
  desktopLyricsHotBounds = null;
  desktopLyricsDragBounds = null;
  stopDesktopLyricsMousePoller();
  stopDesktopLyricsCursorWatcher();
  if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed()) {
    sendDesktopLyricsState();
    desktopLyricsWindow.close();
  }
  desktopLyricsWindow = null;
  broadcastDesktopLyricsEnabledState(false);
}

function nativeWindowHandleDecimal(win) {
  const handle = win.getNativeWindowHandle();
  if (process.arch === 'x64') return handle.readBigUInt64LE(0).toString();
  return String(handle.readUInt32LE(0));
}

/* ===== 壁纸模式（桌面效果层）=====
 * 打开开关后，主窗口**完全不动**（任务栏、焦点、交互照常），另建一张透明、穿透、
 * 置底的整屏窗口来画粒子/歌词（desktop/desktop-stage-window.js）。
 * 效果层不显示内置壁纸，桌面背景交给用户自己的 Wallpaper Engine；
 * 退出就是再点一次开关（托盘菜单里也有同一个入口），不再有全局 Esc。 */
/* 开启壁纸模式：**只建效果层窗口，不动播放器窗口**。
 * 这是用户要求「窗口和任务栏不应该不见、播放器要正常使用」的唯一实现方式：
 * 同一张窗口不可能既贴在桌面层又保留任务栏与焦点。 */
async function enableFullDesktopMode(win, payload = {}) {
  wallpaperState = { ...wallpaperState, ...(payload || {}), enabled: true };
  const runtime = ensureDesktopStageWindowRuntime();
  let result;
  try {
    result = await runtime.open({
      opacity: payload.opacity,
      frameRate: payload.frameRate,
      stageWorld: payload.stageWorld,
    });
  } catch (e) {
    result = { ok: false, enabled: false, error: e && e.message || 'STAGE_OPEN_FAILED' };
  }
  if (result && result.ok === true) {
    result.status = { ...(result.status || {}), escapeShortcutRegistered: false };
    broadcastDesktopWallpaperStatus(result.status);
  }
  return result;
}

async function disableFullDesktopMode(reason = 'wallpaper-mode-toggle') {
  wallpaperState = { ...wallpaperState, enabled: false };
  if (!desktopStageWindowRuntime) {
    broadcastDesktopWallpaperStatus({ enabled: false });
    return { ok: true, enabled: false, status: { enabled: false } };
  }
  const result = await desktopStageWindowRuntime.disable(reason);
  broadcastDesktopWallpaperStatus(result && result.status ? result.status : { enabled: false });
  return result;
}

async function createWallpaperWindow(payload = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { ok: false, enabled: false, error: 'NO_MAIN_WINDOW' };
  }
  /* 2026-11-21 定案：壁纸模式 = 主窗口不动 + 独立效果层窗口。
   * 旧路径（重建主窗口 / 挂 WorkerW）已废弃：它会让窗口和任务栏一起消失，
   * 与用户要求正面冲突。这里只负责效果层窗口的开与关。 */
  return enableFullDesktopMode(mainWindow, payload);
}

/* 临时诊断：壁纸进出只在用户机器上出问题，沙箱里复现不出来。
 * 每一步落一行到 dist/Mineradio/exit-trace.log，定位完删除。 */
function traceWallpaperExit(step, extra) {
  try {
    const file = path.join(path.dirname(process.resourcesPath), 'exit-trace.log');
    fs.appendFileSync(file, `${new Date().toISOString()} ${step} ${JSON.stringify(extra || {})}\n`);
  } catch (_) {}
}

let wallpaperExitPromise = null;

async function closeWallpaperWindow() {
  wallpaperState = { ...wallpaperState, enabled: false };
  if (wallpaperExitPromise) return wallpaperExitPromise;
  wallpaperExitPromise = (async () => {
    const result = await disableFullDesktopMode('wallpaper-mode-off');
    traceWallpaperExit('stage-closed', { ok: !!(result && result.ok) });
    /* 主窗口不需要任何恢复动作：它从来没被改过。这里只把焦点还给它，
     * 让用户点完开关之后能继续用键盘（Esc 关弹层之类）。 */
    if (!appQuitting && !forceQuitting && mainWindow && !mainWindow.isDestroyed()) {
      try { if (!mainWindow.isVisible()) mainWindow.show(); } catch (_) {}
    }
    return result && typeof result === 'object' ? result : { ok: true, enabled: false };
  })();
  try { return await wallpaperExitPromise; }
  finally { wallpaperExitPromise = null; }
}

function closeOverlayWindows() {
  closeDesktopLyricsWindow();
  Promise.resolve(closeWallpaperWindow()).catch(() => {});
}

/* 效果层铺的是「主窗口所在的那块显示器」。用户把播放器拖到另一块屏时，
 * screen 的 display-* 事件不会触发，只有主窗口自己的 move 会响 —— 这里去抖后
 * 让效果层跟过去。同一块屏的移动由 runtime 自己判掉，不会反复 setBounds。 */
let stageFollowDisplayTimer = 0;
function scheduleStageWindowFollowDisplay() {
  if (stageFollowDisplayTimer) clearTimeout(stageFollowDisplayTimer);
  stageFollowDisplayTimer = setTimeout(() => {
    stageFollowDisplayTimer = 0;
    if (!desktopStageWindowRuntime) return;
    if (desktopStageWindowRuntime.getStatus('follow-display').enabled !== true) return;
    try { desktopStageWindowRuntime.reposition('main-window-moved'); } catch (_) {}
  }, 400);
}

// ========== 辅助函数：IPC 信任检查 ==========

function isTrustedMainDocumentUrl(value) {
  try {
    if (!value) return false;
    const url = String(value);
    const port = mainServerPort || process.env.PORT || 3000;
    return url.startsWith(`http://127.0.0.1:${port}/`) || url.startsWith(`http://localhost:${port}/`);
  } catch (_) {
    return false;
  }
}

/* 桌面歌词的 IPC 允许两个来源：主窗口（面板/脚本）与歌词窗口自己（关闭、锁定、拖动）。
 * 其他 renderer（含 iframe）一律拒绝。 */
function isTrustedDesktopLyricsIpc(event) {
  if (isTrustedMainWindowIpc(event)) return true;
  try {
    if (!event || !event.sender || !desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return false;
    if (event.sender.isDestroyed()) return false;
    if (event.senderFrame && event.senderFrame.parent) return false;
    return event.sender === desktopLyricsWindow.webContents;
  } catch (_) {
    return false;
  }
}

function isTrustedMainWindowIpc(event) {
  try {
    if (!event || !event.sender || !mainWindow || mainWindow.isDestroyed()) return false;
    if (event.sender !== mainWindow.webContents || event.sender.isDestroyed()) return false;
    if (event.senderFrame && event.senderFrame.parent) return false;
    const sourceUrl = event.senderFrame && event.senderFrame.url || event.sender.getURL();
    return isTrustedMainDocumentUrl(sourceUrl);
  } catch (_) {
    return false;
  }
}

function isTrustedWallpaperEngineIpc(event) {
  return isTrustedMainWindowIpc(event);
}

/* 效果层窗口（壁纸模式）自己的 IPC：只认那张窗口的主框架。
 * 它加载的是同一份 index.html（?stage=1），所以文档 URL 判据与主窗口一致。 */
function isTrustedStageIpc(event) {
  try {
    if (!event || !event.sender || !desktopStageWindowRuntime) return false;
    const win = desktopStageWindowRuntime.window;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.sender.isDestroyed()) return false;
    if (event.senderFrame && event.senderFrame.parent) return false;
    const sourceUrl = event.senderFrame && event.senderFrame.url || event.sender.getURL();
    return isTrustedMainDocumentUrl(sourceUrl);
  } catch (_) {
    return false;
  }
}

// ========== Spotify OAuth 辅助函数 ==========

function base64Url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createSpotifyPkcePair() {
  const codeVerifier = base64Url(crypto.randomBytes(48));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function spotifyOAuthRedirectMatches(targetUrl, redirectUri) {
  try {
    const target = new URL(String(targetUrl || ''));
    const redirect = new URL(String(redirectUri || ''));
    const normalizePath = (value) => (value || '/').replace(/\/+$/, '') || '/';
    return target.protocol === redirect.protocol &&
      target.host === redirect.host &&
      normalizePath(target.pathname) === normalizePath(redirect.pathname);
  } catch (e) {
    return false;
  }
}

function spotifyOAuthResultHtml(ok, message) {
  const escaped = String(message || '').replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch]));
  return [
    '<!doctype html><meta charset="utf-8">',
    '<title>Spotify Login</title>',
    '<style>',
    'html,body{margin:0;height:100%;background:#101414;color:#f3fff6;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}',
    'body{display:grid;place-items:center;}',
    'main{max-width:520px;padding:30px;text-align:center;}',
    '.brand{font-size:12px;letter-spacing:.24em;color:#1ed760;font-weight:900;margin-bottom:14px;}',
    'h1{font-size:26px;margin:0 0 12px;font-weight:850;}',
    'p{margin:0 auto;color:rgba(243,255,246,.72);line-height:1.7;font-size:14px;}',
    '</style>',
    '<main><div class="brand">SPOTIFY</div><h1>' + (ok ? '授权完成' : '授权失败') + '</h1><p>' + escaped + '</p></main>',
  ].join('');
}

function startSpotifyOAuthCallbackServer(redirectUri, onCallback) {
  return new Promise((resolve, reject) => {
    let redirect = null;
    try {
      redirect = new URL(String(redirectUri || ''));
    } catch (e) {
      reject(Object.assign(new Error('SPOTIFY_REDIRECT_URI_INVALID'), { code: 'SPOTIFY_REDIRECT_URI_INVALID' }));
      return;
    }
    if (redirect.protocol !== 'http:') {
      reject(Object.assign(new Error('SPOTIFY_REDIRECT_URI_MUST_BE_HTTP_LOCALHOST'), { code: 'SPOTIFY_REDIRECT_URI_MUST_BE_HTTP_LOCALHOST' }));
      return;
    }
    const port = Number(redirect.port || 80);
    const host = redirect.hostname || '127.0.0.1';
    const normalizePath = (value) => (value || '/').replace(/\/+$/, '') || '/';
    const expectedPath = normalizePath(redirect.pathname);
    const callbackServer = http.createServer(async (req, res) => {
      let current = null;
      try {
        current = new URL(req.url || '/', redirect.origin);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad callback URL');
        return;
      }
      if (normalizePath(current.pathname) !== expectedPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      try {
        const result = await onCallback(current);
        const ok = !!(result && result.ok);
        res.writeHead(ok ? 200 : 500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(spotifyOAuthResultHtml(ok, (result && (result.message || result.error)) || (ok ? '可以回到 Mineradio。' : '请回到 Mineradio 重新尝试。')));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(spotifyOAuthResultHtml(false, e && e.message || 'SPOTIFY_OAUTH_CALLBACK_FAILED'));
      }
    });
    callbackServer.once('error', (err) => {
      const code = err && err.code === 'EADDRINUSE' ? 'SPOTIFY_CALLBACK_PORT_BUSY' : (err && err.code || 'SPOTIFY_CALLBACK_SERVER_FAILED');
      reject(Object.assign(new Error(code), { code, cause: err }));
    });
    callbackServer.listen(port, host, () => {
      resolve({
        server: callbackServer,
        close: () => {
          try { callbackServer.close(); } catch (_) {}
        },
      });
    });
  });
}

async function openSpotifyMusicLoginWindow(owner, options) {
  /* external=true：借鉴 Folia 的「打开浏览器」方式 —— 用系统浏览器完成授权，
     本机 43879 回调服务器照常接 code，PKCE / state / token 加密存储链路完全复用。 */
  const external = !!(options && options.external);
  const config = spotifyApi().getSpotifyOAuthConfig();
  if (!config.configured) {
    return {
      ok: false,
      provider: 'spotify',
      error: 'SPOTIFY_OAUTH_NOT_CONFIGURED',
      missing: config.missing,
      redirectUri: config.redirectUri,
      message: 'Spotify 登录需要先配置 SPOTIFY_CLIENT_ID，并在 Spotify Developer Dashboard 登记本地回调地址 ' + config.redirectUri,
    };
  }

  const oauthState = crypto.randomBytes(16).toString('hex');
  const pkce = createSpotifyPkcePair();
  let authUrl = '';
  try {
    authUrl = spotifyApi().buildSpotifyOAuthAuthorizeUrl({
      state: oauthState,
      codeChallenge: pkce.codeChallenge,
      redirectUri: config.redirectUri,
      scope: config.scope,
    });
  } catch (e) {
    return {
      ok: false,
      provider: 'spotify',
      error: e.code || e.message,
      missing: e.missing || config.missing,
      message: e.message || 'Spotify 授权地址生成失败',
    };
  }

  return new Promise(async (resolve) => {
    let settled = false;
    let exchangeStarted = false;
    let callbackServer = null;
    let loginWindow = null;
    let externalTimer = null;

    const finish = (result) => {
      if (settled) return result;
      settled = true;
      if (externalTimer) clearTimeout(externalTimer);
      if (callbackServer && typeof callbackServer.close === 'function') callbackServer.close();
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.close();
      resolve(result);
      return result;
    };

    const exchangeFromRedirect = async (targetUrl, event) => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (exchangeStarted) return { ok: true, provider: 'spotify', message: 'Spotify 授权正在处理。' };
      exchangeStarted = true;
      let parsed = null;
      try {
        parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
      } catch (e) {
        return finish({ ok: false, provider: 'spotify', error: 'SPOTIFY_OAUTH_BAD_REDIRECT', message: e.message });
      }
      const returnedState = parsed.searchParams.get('state') || '';
      if (returnedState !== oauthState) {
        return finish({ ok: false, provider: 'spotify', error: 'SPOTIFY_OAUTH_STATE_MISMATCH', message: 'Spotify 授权状态校验失败，请重新登录。' });
      }
      const oauthError = parsed.searchParams.get('error') || '';
      if (oauthError) {
        return finish({
          ok: false,
          provider: 'spotify',
          error: oauthError,
          message: parsed.searchParams.get('error_description') || 'Spotify 授权已取消或失败。',
        });
      }
      const code = parsed.searchParams.get('code') || '';
      if (!code) {
        return finish({ ok: false, provider: 'spotify', error: 'SPOTIFY_OAUTH_CODE_MISSING', message: 'Spotify 回调没有返回 code。' });
      }
      try {
        const info = await spotifyApi().exchangeSpotifyOAuthCode({
          code,
          codeVerifier: pkce.codeVerifier,
          redirectUri: config.redirectUri,
        });
        return finish(Object.assign({ ok: true, provider: 'spotify', opened: true }, info || {}, {
          redirectUri: config.redirectUri,
          message: 'Spotify 登录成功，会员状态、歌单和 Liked Songs 已可同步。',
        }));
      } catch (e) {
        return finish({
          ok: false,
          provider: 'spotify',
          error: e.code || e.message || 'SPOTIFY_OAUTH_EXCHANGE_FAILED',
          message: e.message || 'Spotify token 换取失败。',
          missing: e.missing || [],
        });
      }
    };

    try {
      callbackServer = await startSpotifyOAuthCallbackServer(config.redirectUri, exchangeFromRedirect);
    } catch (e) {
      resolve({
        ok: false,
        provider: 'spotify',
        error: e.code || e.message || 'SPOTIFY_CALLBACK_SERVER_FAILED',
        redirectUri: config.redirectUri,
        message: (e.code || e.message) === 'SPOTIFY_CALLBACK_PORT_BUSY'
          ? 'Spotify 本地回调端口被占用，请关闭占用该端口的程序后重试（' + config.redirectUri + '）。'
          : 'Spotify 本地回调端口启动失败：' + (e.message || e.code || ''),
      });
      return;
    }

    /* 系统浏览器路径：不开 Electron 登录窗，浏览器跳回本机回调时由 callbackServer
       触发同一个 exchangeFromRedirect → finish()。没有窗口可关，用 10 分钟超时兜底。 */
    if (external) {
      try {
        await shell.openExternal(authUrl);
      } catch (e) {
        finish({ ok: false, provider: 'spotify', error: e.message || 'SPOTIFY_EXTERNAL_BROWSER_FAILED', message: '无法打开系统浏览器：' + (e.message || '') });
        return;
      }
      externalTimer = setTimeout(() => finish({
        ok: false, provider: 'spotify', cancelled: true,
        message: 'Spotify 授权超时（10 分钟），请重新点击打开浏览器。'
      }), 10 * 60 * 1000);
      return;
    }

    loginWindow = new BrowserWindow({
      width: 900,
      height: 760,
      minWidth: 720,
      minHeight: 560,
      parent: owner && !owner.isDestroyed() ? owner : undefined,
      modal: false,
      show: false,
      autoHideMenuBar: true,
      title: 'Spotify 授权',
      backgroundColor: '#101414',
      icon: APP_ICON_ICO,
      webPreferences: {
        partition: SPOTIFY_LOGIN_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const handleMaybeRedirect = (targetUrl, event) => {
      if (!spotifyOAuthRedirectMatches(targetUrl, config.redirectUri)) return false;
      exchangeFromRedirect(targetUrl, event).catch((e) => {
        finish({ ok: false, provider: 'spotify', error: e.message || 'SPOTIFY_OAUTH_EXCHANGE_FAILED' });
      });
      return true;
    };

    guardLoginWindowNavigation(loginWindow, SPOTIFY_LOGIN_HOSTS, handleMaybeRedirect);
    loginWindow.on('ready-to-show', () => loginWindow.show());
    loginWindow.on('closed', () => {
      if (!settled) finish({ ok: false, provider: 'spotify', cancelled: true, message: 'Spotify 授权窗口已关闭。' });
    });
    loginWindow.loadURL(authUrl).catch((e) => finish({ ok: false, provider: 'spotify', error: e.message || 'Spotify 授权页打开失败' }));
  });
}

async function clearSpotifyMusicLoginSession() {
  const cookieSession = session.fromPartition(SPOTIFY_LOGIN_PARTITION);
  await cookieSession.clearStorageData({
    storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage'],
  });
  spotifyApi().clearSpotifyToken();
  return { ok: true, provider: 'spotify' };
}

// ========== Login Easter Egg 辅助函数 ==========

function loginEasterEggLockedResult() {
  return {
    ok: false,
    unlocked: false,
    error: 'LOGIN_EASTER_EGG_LOCKED',
    message: '请先完成登录彩蛋解锁。',
  };
}

async function clearAllProviderLoginState(reason) {
  try {
    await clearNeteaseMusicLoginSession();
    await clearQQMusicLoginSession();
    await clearKugouMusicLoginSession();
    await qishuiLocal().clearQishuiMusicLoginSession();
    await clearSpotifyMusicLoginSession();
    console.log('[LoginEasterEgg] all provider login state cleared:', reason);
    return { ok: true };
  } catch (e) {
    console.warn('[LoginEasterEgg] clear login state failed:', e.message);
    return { ok: false, error: e.message };
  }
}

async function initializeLoginEasterEggGate() {
  if (!loginEasterEggGate) return { ok: false, unlocked: false, error: 'LOGIN_EASTER_EGG_NOT_INITIALIZED' };
  const status = await loginEasterEggGate.initialize(() => clearAllProviderLoginState('startup-gate'));
  if (status.resetPerformed) {
    console.log('[LoginEasterEgg] first-run login credentials reset', {
      gateVersion: LOGIN_EASTER_EGG_GATE_VERSION,
      ok: status.resetComplete,
      error: status.error || '',
    });
  }
  return status;
}

// ========== Wallpaper Engine 辅助函数 ==========

function clearWallpaperEngineCaptureGrant(sessionId = '') {
  const expectedSessionId = String(sessionId || '');
  if (expectedSessionId && !wallpaperEngineCaptureGrant) return false;
  if (expectedSessionId && wallpaperEngineCaptureGrant.sessionId !== expectedSessionId) return false;
  if (!wallpaperEngineCaptureGrant) return false;
  wallpaperEngineCaptureGrant = null;
  wallpaperEngineCaptureSourceId = '';
  return true;
}

function wallpaperEngineProvidesDesktopBackdrop() {
  if (!wallpaperEngineRuntime) return false;
  const status = wallpaperEngineRuntime.getStatus();
  return !!(status && status.active === true
    && status.captureMode === 'dwm-thumbnail'
    && status.dwmSurfaceReady === true
    && status.dwmSurfaceActive === true
    && Number(status.dwmSurfaceWindowId) > 0);
}

async function broadcastDesktopWallpaperStatus(status) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
  const desktopStatus = desktopStageWindowRuntime
    ? desktopStageWindowRuntime.getStatus('broadcast')
    : { enabled: false, supported: process.platform === 'win32' };
  mainWindow.webContents.send('mineradio-wallpaper-runtime-state', {
    ...(status || desktopStatus),
    recoveryTrayAvailable: !!tray,
    escapeShortcutRegistered: false,
  });
  if (tray) createOrUpdateTray();
}

ipcMain.handle('mineradio-get-api-token', () => mineradioApiToken || process.env.MINERADIO_API_TOKEN || '');

/* 播放时阻止系统休眠（设置页「播放行为」）。
 * 只用一个 prevent-display-sleep 类型的 blocker，开/关都按当前状态幂等收敛：
 * 反复调用不会叠加 id，也不会在已经停止的情况下再去 stop 一个失效 id。
 * 渲染层负责只在「设置开着且真的在出声」时传 true，暂停/切歌/结束都会传 false。 */
let playbackPowerBlockerId = null;
function setPlaybackPowerBlocker(enabled) {
  const active = playbackPowerBlockerId !== null && powerSaveBlocker.isStarted(playbackPowerBlockerId);
  if (enabled && !active) {
    playbackPowerBlockerId = powerSaveBlocker.start('prevent-display-sleep');
  } else if (!enabled && active) {
    powerSaveBlocker.stop(playbackPowerBlockerId);
    playbackPowerBlockerId = null;
  }
  const nextActive = playbackPowerBlockerId !== null && powerSaveBlocker.isStarted(playbackPowerBlockerId);
  return { ok: true, active: nextActive };
}
ipcMain.handle('mineradio-set-playback-power-blocker', (_event, enabled) => setPlaybackPowerBlocker(!!enabled));

ipcMain.handle('desktop-window-minimize', (event) => {
  const win = getSenderWindow(event);
  if (win === mainWindow && fullDesktopModeRuntime && fullDesktopModeRuntime.getStatus('window-minimize').enabled === true) {
    return getWindowState(win);
  }
  /* 「后台托盘」语义搬到这里：想驻留就点最小化，关闭按钮永远完全退出。 */
  if (win === mainWindow && closeBehavior === 'tray') {
    createOrUpdateTray();
    win.hide();
    return getWindowState(win);
  }
  win?.minimize();
  return getWindowState(win);
});

ipcMain.handle('desktop-window-restore', async (event) => {
  const win = getSenderWindow(event);
  if (!win || win.isDestroyed()) return null;
  if (win === mainWindow && fullDesktopModeRuntime && fullDesktopModeRuntime.getStatus('window-restore').enabled === true) {
    return getWindowState(win);
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  try { win.moveTop(); } catch (_) { }
  try { win.focus(); } catch (_) { }
  sendWindowState(win);
  return getWindowState(win);
});

ipcMain.handle('desktop-window-toggle-maximize', (event) => {
  toggleFullscreen(getSenderWindow(event));
});

ipcMain.handle('desktop-window-toggle-fullscreen', (event) => {
  toggleFullscreen(getSenderWindow(event));
});

ipcMain.handle('desktop-window-exit-fullscreen-windowed', (event) => {
  exitFullscreenToWindow(getSenderWindow(event));
});

ipcMain.handle('desktop-window-get-state', (event) => {
  return getWindowState(getSenderWindow(event));
});

ipcMain.handle('desktop-window-close', (event, behavior) => {
  if (behavior) closeBehavior = normalizeCloseBehavior(behavior);
  const win = getSenderWindow(event) || mainWindow;
  /* 关闭按钮的语义由设置决定（默认仍是完全退出）：
   *   exit → 直接 forceExitApp，不再 win.close() 后干等 window-all-closed：
   *          只要还有登录窗 / 桌面歌词 / 壁纸层活着，那个事件就永远不来。
   *   tray → 隐藏主窗 + 建托盘，进程与播放都留着，托盘菜单「退出」才是真的结束。 */
  if (closeAction === 'tray' && !forceQuitting && win && win === mainWindow && !win.isDestroyed()) {
    try { createOrUpdateTray(); } catch (_) { }
    try { win.hide(); } catch (_) { }
    try { sendWindowState(win); } catch (_) { }
    return { ok: true, hidden: true, closeAction: 'tray' };
  }
  forceExitApp('window-close-button');
});

ipcMain.handle('desktop-window-get-close-behavior', () => {
  return { behavior: closeBehavior };
});

ipcMain.handle('desktop-window-get-close-action', () => {
  return { action: closeAction };
});

ipcMain.handle('desktop-window-set-close-action', (_event, action) => {
  closeAction = normalizeCloseAction(action);
  if (closeAction === 'tray') createOrUpdateTray();
  return { action: closeAction };
});

ipcMain.handle('desktop-window-set-close-behavior', (_event, behavior) => {
  closeBehavior = normalizeCloseBehavior(behavior);
  if (closeBehavior === 'tray') createOrUpdateTray();
  else destroyTray();
  return { behavior: closeBehavior };
});

ipcMain.handle('mineradio-cache-get-settings', async () => {
  return cacheSettingsSnapshot();
});

ipcMain.handle('mineradio-cache-choose-directory', async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: '选择 Mineradio 缓存目录',
      defaultPath: cacheSettings ? cacheSettings.rootPath : app.getPath('userData'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, path: result.filePaths[0] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

/* 改缓存目录前由渲染进程把 localStorage 全量交过来。必须走这条路：跨 profile
 * 复制 Chromium 的 leveldb 实测无效（文件字节一致，崩溃后仍只读到应用新建的键）。 */
ipcMain.handle('mineradio-cache-save-settings-snapshot', (_event, payload) => {
  if (!isTrustedMainWindowIpc(_event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  const values = payload && typeof payload === 'object' ? payload.values : null;
  const saved = writeSettingsSnapshot(values);
  return { ok: saved, keys: saved ? Object.keys(values || {}).length : 0 };
});
ipcMain.handle('mineradio-cache-consume-settings-snapshot', () => ({ ok: consumeSettingsSnapshot() }));

ipcMain.handle('mineradio-cache-set-settings', async (event, payload) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    const rootPath = normalizeCacheRootPath(payload && payload.rootPath);
    console.log('[CacheSettings] set-settings called, rootPath:', rootPath);
    const next = normalizeCacheSettings({ rootPath: rootPath });
    // 校验目录可写
    try { fs.mkdirSync(next.rootPath, { recursive: true }); fs.accessSync(next.rootPath, fs.constants.W_OK); }
    catch (e) { return { ok: false, error: '目录不可写: ' + e.message }; }
    const prev = cacheSettings || normalizeCacheSettings(null);
    const changed = prev.rootPath !== next.rootPath;
    ensureCacheDirectories(next);
    // 改目录时把旧目录里值得保留的缓存（节奏分析/歌词）搬过去；Chromium 缓存不搬。
    const migration = (changed && prev.rootPath !== next.rootPath)
      ? await migrateCacheDirectory(prev, next)
      : { copied: 0, skipped: 0, failed: 0 };
    if (migration.copied || migration.failed) {
      console.log('[CacheSettings] migrated cache:', JSON.stringify(migration));
    }
    /* 缓存根变了 → 先把当前 profile 的 Local State 存下来（含 safeStorage 的 OS
     * 加密密钥），否则新 profile 换密钥、所有平台登录 cookie 全部解不开。 */
    const localStateSnapshotSaved = (changed && prev.chromiumPath !== next.chromiumPath)
      ? snapshotProfileLocalState(prev)
      : false;
    const wroteOk = writeCacheSettings(next);
    console.log('[CacheSettings] write result:', wroteOk, 'config path:', cacheSettingsConfigPath());
    /* 缓存根变了 → 设置快照必须由渲染进程提供（它才读得到 localStorage）。
     * 前端在调用本 IPC 之前会先 invoke 'mineradio-cache-save-settings-snapshot'；
     * 这里只报告快照是否就位，便于前端提示。 */
    const settingsSnapshotReady = (changed && prev.chromiumPath !== next.chromiumPath)
      ? fs.existsSync(cacheSettingsSnapshotPath())
      : false;
    if (changed && prev.chromiumPath !== next.chromiumPath && !settingsSnapshotReady) {
      console.warn('[CacheSettings] cache root changed without a settings snapshot; UI settings will fall back to defaults after restart');
    }
    cacheSettings = next;
    const snapshot = await cacheSettingsSnapshot();
    snapshot.migration = migration;
    snapshot.settingsSnapshotReady = settingsSnapshotReady;
    snapshot.localStateSnapshotSaved = localStateSnapshotSaved;
    return snapshot;
  } catch (e) {
    console.error('[CacheSettings] set-settings error:', e);
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-hotkeys-configure-global', (_event, bindings) => {
  return configureMineradioGlobalHotkeys(bindings);
});

// 「进入卡顿随车记录仪」：渲染层把每次冷启动进入主界面的卡顿采样写成一行 JSON，
// 追加到稳定数据目录下的 logs/enter-perf.log。仅本地诊断用，无任何遥测上报。
// 注意：这里不能用 app.getPath('userData') —— setPath('cache') 会把它篡改成
// chromium 缓存目录（见 _REAL_APP_DATA 处的注释），日志会被当缓存清掉。
ipcMain.handle('mineradio-perf-note', (_event, payload) => {
  try {
    const line = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (!line || line.length > 256 * 1024) return false;
    let root;
    try { root = _REAL_APP_DATA; } catch (_) { root = ''; }
    if (!root) { try { root = app.getPath('appData'); } catch (_) { root = app.getPath('userData'); } }
    const dir = path.join(root, APP_NAME, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'enter-perf.log'), line + '\n', 'utf8');
    return true;
  } catch (e) {
    console.warn('[PerfNote] write failed:', e.message);
    return false;
  }
});

ipcMain.handle('mineradio-export-json-file', async (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    const owner = getSenderWindow(event);
    const defaultName = String(payload.defaultName || 'mineradio-export.json').replace(/[\\/:*?"<>|]+/g, '-');
    const result = await dialog.showSaveDialog(owner, {
      title: '导出 Mineradio 存档',
      defaultPath: defaultName.toLowerCase().endsWith('.json') ? defaultName : `${defaultName}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    const text = typeof payload.text === 'string' ? payload.text : JSON.stringify(payload.data || {}, null, 2);
    fs.writeFileSync(result.filePath, text, 'utf8');
    return { ok: true, filePath: result.filePath };
  } catch (e) {
    return { ok: false, error: e.message || 'EXPORT_FAILED' };
  }
});

ipcMain.handle('mineradio-import-json-file', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    const owner = getSenderWindow(event);
    const result = await dialog.showOpenDialog(owner, {
      title: '导入 Mineradio 存档',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return { ok: false, canceled: true };
    const filePath = result.filePaths[0];
    const text = fs.readFileSync(filePath, 'utf8');
    return { ok: true, filePath, text };
  } catch (e) {
    return { ok: false, error: e.message || 'IMPORT_FAILED' };
  }
});

ipcMain.handle('netease-music-open-login', async (event) => {
  return openNeteaseMusicLoginWindow(getSenderWindow(event));
});

ipcMain.handle('netease-music-clear-login', async () => {
  return clearNeteaseMusicLoginSession();
});

ipcMain.handle('qq-music-open-login', async (event, options) => {
  return openQQMusicLoginWindow(getSenderWindow(event), options || {});
});

ipcMain.handle('qq-music-clear-login', async () => {
  return clearQQMusicLoginSession();
});

ipcMain.handle('kugou-music-open-login', async (event) => {
  return openKugouMusicLoginWindow(getSenderWindow(event));
});

ipcMain.handle('kugou-music-clear-login', async () => {
  return clearKugouMusicLoginSession();
});

// ========== Qishui IPC handlers ==========

ipcMain.handle('qishui-music-clear-login', async () => {
  return qishuiLocal().clearQishuiMusicLoginSession();
});

// ========== Spotify IPC handlers ==========

ipcMain.handle('spotify-music-open-login', async (event) => {
  return openSpotifyMusicLoginWindow(getSenderWindow(event));
});

/* Folia 式「打开浏览器」授权：同一个 PKCE / 回调服务器，只是把授权页交给系统浏览器 */
ipcMain.handle('spotify-music-open-login-external', async (event) => {
  return openSpotifyMusicLoginWindow(getSenderWindow(event), { external: true });
});

ipcMain.handle('spotify-music-clear-login', async () => {
  return clearSpotifyMusicLoginSession();
});

// 桌面宠物 · 打开 Petdex 宠物库。
// 目标地址硬编码：不接收渲染进程传入的 URL，这个 IPC 就不会退化成「任意链接打开器」。
ipcMain.handle('mineradio-open-petdex', async () => {
  // 实测：/zh/pets 与 /pets 都是 404（列表页不存在）；/zh 首页可用（含精选、合集、排行榜）
  const target = 'https://petdex.dev/zh';
  try {
    await shell.openExternal(target);
    return { ok: true, url: target };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

ipcMain.handle('spotify-status', async (_event) => {
  try {
    return await spotifyApi().handleSpotifyStatus();
  } catch (e) {
    return { ok: false, error: e.message, loggedIn: false };
  }
});

ipcMain.handle('spotify-config', async (_event) => {
  try {
    const config = spotifyApi().getSpotifyOAuthConfig();
    return { ok: true, ...config };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('spotify-save-config', async (_event, payload) => {
  try {
    const result = spotifyApi().saveSpotifyConfig(payload || {});
    return { ok: true, ...result };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('spotify-search', async (_event, query, options) => {
  try {
    return await spotifyApi().handleSpotifySearch(query, options);
  } catch (e) {
    return { ok: false, error: e.message, songs: [] };
  }
});

ipcMain.handle('spotify-recommendations', async (_event, options) => {
  try {
    return await spotifyApi().handleSpotifyRecommendations(options);
  } catch (e) {
    return { ok: false, error: e.message, songs: [] };
  }
});

ipcMain.handle('spotify-user-playlists', async (_event) => {
  try {
    return await spotifyApi().handleSpotifyUserPlaylists();
  } catch (e) {
    return { ok: false, error: e.message, playlists: [] };
  }
});

ipcMain.handle('spotify-playlist-tracks', async (_event, playlistId, options) => {
  try {
    return await spotifyApi().handleSpotifyPlaylistTracks(playlistId, options);
  } catch (e) {
    return { ok: false, error: e.message, songs: [] };
  }
});

// ---- 内置歌单库（Mineradio 本机歌单，可混存五个平台的歌曲）----
function builtInPlaylistMutationError(error) {
  return { ok: false, error: (error && (error.code || error.message)) || 'BUILT_IN_PLAYLIST_MUTATION_FAILED' };
}

// ---- 本地音乐库（用户主动导入的音频，经 mineradio-local:// 播放）----
function pruneLocalMusicImportCapabilities() {
  const now = Date.now();
  for (const [token, capability] of localMusicImportCapabilities) {
    if (!capability || capability.expiresAt <= now) localMusicImportCapabilities.delete(token);
  }
  while (localMusicImportCapabilities.size > 8) {
    const oldest = localMusicImportCapabilities.keys().next().value;
    if (!oldest) break;
    localMusicImportCapabilities.delete(oldest);
  }
}

ipcMain.handle('mineradio-local-library-list', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, count: 0, tracks: [], error: 'UNTRUSTED_SENDER' };
  try {
    return await localMusicLibrary.listTracks();
  } catch (error) {
    return { ok: false, count: 0, tracks: [], error: error.message || 'LOCAL_LIBRARY_READ_FAILED' };
  }
});

ipcMain.handle('mineradio-local-library-lyric', async (event, localFileId) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, lyric: '', lyricSource: '', error: 'UNTRUSTED_SENDER' };
  try {
    return localMusicLibrary.lyricForTrack(localFileId);
  } catch (error) {
    return { ok: false, lyric: '', lyricSource: '', error: error.message || 'LOCAL_LYRIC_READ_FAILED' };
  }
});

ipcMain.handle('mineradio-local-library-authorize', async (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, count: 0, error: 'UNTRUSTED_SENDER' };
  const files = [];
  const seen = new Set();
  for (const item of (Array.isArray(payload && payload.files) ? payload.files : []).slice(0, 50000)) {
    const requestedPath = String(item && item.path || '').trim();
    if (!requestedPath || /^[\\/]{2}/.test(requestedPath) || !path.isAbsolute(requestedPath)) continue;
    if (!/\.(mp3|flac|wav|ogg|m4a|aac|opus)$/i.test(requestedPath)) continue;
    let filePath = '';
    try {
      filePath = fs.realpathSync.native ? fs.realpathSync.native(requestedPath) : fs.realpathSync(requestedPath);
      if (/^[\\/]{2}/.test(filePath) || !fs.statSync(filePath).isFile()) continue;
    } catch (_) {
      continue;
    }
    const identity = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
    if (seen.has(identity)) continue;
    seen.add(identity);
    files.push({
      path: filePath,
      relativePath: String(item && item.relativePath || path.basename(filePath)).replace(/\0/g, '').slice(0, 2000),
    });
  }
  if (!files.length) return { ok: false, count: 0, error: 'NO_AUTHORIZED_LOCAL_AUDIO' };
  pruneLocalMusicImportCapabilities();
  const token = crypto.randomBytes(24).toString('hex');
  localMusicImportCapabilities.set(token, {
    senderId: event.sender.id,
    files,
    expiresAt: Date.now() + 3 * 60 * 1000,
  });
  return { ok: true, count: files.length, token };
});

ipcMain.handle('mineradio-local-library-import', async (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, count: 0, tracks: [], error: 'UNTRUSTED_SENDER' };
  pruneLocalMusicImportCapabilities();
  const token = String(payload && payload.token || '').trim().toLowerCase();
  const capability = /^[a-f0-9]{48}$/.test(token) ? localMusicImportCapabilities.get(token) : null;
  if (!capability || capability.senderId !== event.sender.id || capability.expiresAt <= Date.now()) {
    return { ok: false, count: 0, tracks: [], error: 'LOCAL_IMPORT_CAPABILITY_INVALID' };
  }
  localMusicImportCapabilities.delete(token);
  try {
    return await localMusicLibrary.importFiles(capability.files, { replace: false });
  } catch (error) {
    return { ok: false, count: 0, tracks: [], error: error.code || error.message || 'LOCAL_LIBRARY_IMPORT_FAILED' };
  }
});

ipcMain.handle('mineradio-built-in-playlists-list', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return builtInPlaylistLibrary.listSync();
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-page', async (event, id, options) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return builtInPlaylistLibrary.page(id, options);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-create', async (event, name) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.create(name);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-rename', async (event, id, name) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.rename(id, name);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-delete', async (event, id) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.delete(id);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-add-track', async (event, id, track) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.addTrack(id, track);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-remove-track', async (event, id, index) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.removeTrack(id, index);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-reorder-track', async (event, id, fromIndex, toIndex) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.reorderTrack(id, fromIndex, toIndex);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-import', async (event, payload) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await builtInPlaylistLibrary.importPlaylists(payload);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('mineradio-built-in-playlist-export', async (event, id) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return builtInPlaylistLibrary.exportPayload(id);
  } catch (e) {
    return builtInPlaylistMutationError(e);
  }
});

ipcMain.handle('spotify-song-url', async (_event, songId) => {
  try {
    return await spotifyApi().handleSpotifySongUrl(songId);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('spotify-lyric', async (_event, songId) => {
  try {
    return await spotifyApi().handleSpotifyLyric(songId);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('spotify-logout', async () => {
  spotifyApi().clearSpotifyToken();
  return { ok: true };
});

// ========== Wallpaper Engine IPC handlers ==========

ipcMain.handle('mineradio-wallpaper-engine-list', async (event, payload = {}) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, projects: [], count: 0, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const library = ensureWallpaperEngineLibrary();
    const snapshot = await library.list({ force: payload && payload.force === true });
    const runtime = await ensureWallpaperEngineRuntime().probe(payload && payload.force === true);
    return { ...snapshot, runtime };
  } catch (error) {
    return { ok: false, projects: [], count: 0, error: error.message || 'WALLPAPER_ENGINE_SCAN_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-project-details', async (event, id) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const library = ensureWallpaperEngineLibrary();
    return await library.getProjectDetails(String(id || ''));
  } catch (error) {
    return { ok: false, error: error.message || 'WALLPAPER_ENGINE_PROJECT_DETAILS_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-choose-directory', async (event) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, canceled: false, projects: [], count: 0, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const library = ensureWallpaperEngineLibrary();
    const options = {
      title: '识别并导入 Wallpaper Engine 项目',
      buttonLabel: '识别此目录',
      properties: ['openDirectory'],
    };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return { ok: true, canceled: true };
    const snapshot = await library.addManualRoot(result.filePaths[0]);
    const runtime = await ensureWallpaperEngineRuntime().probe(false);
    return { ...snapshot, runtime, canceled: false };
  } catch (error) {
    return { ok: false, canceled: false, projects: [], count: 0, error: error.message || 'WALLPAPER_ENGINE_IMPORT_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-choose-project-file', async (event) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, canceled: false, projects: [], count: 0, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const library = ensureWallpaperEngineLibrary();
    const options = {
      title: '选择 Wallpaper Engine 的 project.json 或场景包（.pkg/.pak）',
      buttonLabel: '导入此项目',
      properties: ['openFile'],
      filters: [
        { name: 'Wallpaper Engine 项目', extensions: ['pkg', 'pak', 'json'] },
      ],
    };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return { ok: true, canceled: true };
    const selected = path.resolve(result.filePaths[0]);
    const snapshot = await library.addManualProjectFile(selected);
    const runtime = await ensureWallpaperEngineRuntime().probe(false);
    return { ...snapshot, runtime, canceled: false };
  } catch (error) {
    return { ok: false, canceled: false, projects: [], count: 0, error: error.message || 'WALLPAPER_ENGINE_IMPORT_PROJECT_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-remove-directory', async (event, rootId) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, projects: [], count: 0, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const library = ensureWallpaperEngineLibrary();
    const snapshot = await library.removeManualRoot(rootId);
    const runtime = await ensureWallpaperEngineRuntime().probe(false);
    return { ...snapshot, runtime };
  } catch (error) {
    return { ok: false, projects: [], count: 0, error: error.message || 'WALLPAPER_ENGINE_REMOVE_ROOT_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-runtime-status', async (event, payload = {}) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, available: false, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const runtime = ensureWallpaperEngineRuntime();
    const probe = await runtime.probe(payload && payload.force === true);
    return { ...probe, ...runtime.getStatus(), pending: runtime.pending != null };
  } catch (error) {
    return { ok: false, available: false, error: error.message || 'WALLPAPER_ENGINE_RUNTIME_PROBE_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-start-scene', async (event, payload = {}) => {
  let operation = 0;
  let startedSessionId = '';
  let runtime = null;
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    runtime = ensureWallpaperEngineRuntime();
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'WALLPAPER_ENGINE_NO_HOST_WINDOW' };
    operation = ++wallpaperEngineCaptureOperation;
    const result = await runtime.start(String(payload.id || ''), {
      width: Math.max(640, Math.min(7680, Number(payload.width) || 1280)),
      height: Math.max(360, Math.min(4320, Number(payload.height) || 720)),
      fps: Math.max(24, Math.min(240, Number(payload.fps) || 60)),
    });
    startedSessionId = String(result && result.sessionId || '');
    if (operation !== wallpaperEngineCaptureOperation) {
      await runtime.stop(startedSessionId).catch(() => {});
      return { ok: false, error: 'WALLPAPER_ENGINE_START_SUPERSEDED', sessionId: startedSessionId };
    }
    return { ...result, capturePrepared: true, captureMode: 'dwm-thumbnail' };
  } catch (error) {
    if (startedSessionId && runtime) {
      clearWallpaperEngineCaptureGrant(startedSessionId);
      await runtime.stop(startedSessionId).catch(() => {});
    }
    return { ok: false, error: error.code || error.message || 'WALLPAPER_ENGINE_SCENE_START_FAILED', sessionId: startedSessionId };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-stop-scene', async (event, payload = {}) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    if (!wallpaperEngineRuntime) return { ok: false, error: 'WALLPAPER_ENGINE_NOT_INITIALIZED' };
    const sessionId = String(payload.sessionId || '');
    const stopAll = payload && payload.all === true || !sessionId;
    if (stopAll) {
      wallpaperEngineCaptureOperation += 1;
      clearWallpaperEngineCaptureGrant();
    }
    const result = await wallpaperEngineRuntime.stop(stopAll ? '' : sessionId);
    return result;
  } catch (error) {
    return { ok: false, error: error.code || error.message || 'WALLPAPER_ENGINE_SCENE_STOP_FAILED' };
  }
});

// ========== Full Desktop Mode IPC handlers ==========

ipcMain.handle('mineradio-full-desktop-set-icons-visible', async (event, visible) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'DESKTOP_MODE_UNTRUSTED_SENDER' };
  if (!fullDesktopModeRuntime) return { ok: false, error: 'FULL_DESKTOP_NOT_INITIALIZED' };
  return fullDesktopModeRuntime.setDesktopIconsVisible(visible !== false, 'renderer-icons-visible');
});

ipcMain.handle('mineradio-full-desktop-set-software-lock', async (event, locked) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'DESKTOP_MODE_UNTRUSTED_SENDER' };
  if (!fullDesktopModeRuntime) return { ok: false, error: 'FULL_DESKTOP_NOT_INITIALIZED' };
  return fullDesktopModeRuntime.setSoftwareInteractionLocked(locked === true, 'renderer-software-lock');
});

ipcMain.on('mineradio-full-desktop-icon-shields', (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return;
  if (!fullDesktopModeRuntime) return;
  const rects = payload && payload.enabled === true && payload.interactive === true
    ? payload.rects
    : [];
  fullDesktopModeRuntime.updateIconShields(
    Array.isArray(rects) ? rects : [],
    payload && payload.viewport && typeof payload.viewport === 'object' ? payload.viewport : {}
  );
});

ipcMain.on('mineradio-full-desktop-request-keyboard-focus', (event, reason) => {
  if (!isTrustedMainWindowIpc(event)) return;
  if (!fullDesktopModeRuntime) return;
  const focusResult = fullDesktopModeRuntime.requestKeyboardFocus(
    `renderer-${String(reason || 'pointerdown').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 64)}`
  );
  if (focusResult && focusResult.ok) return;
  const desktopStatus = fullDesktopModeRuntime.getStatus('renderer-keyboard-focus-fallback');
  if (desktopStatus && desktopStatus.enabled) return;
  const webContents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (!webContents || webContents.isDestroyed() || typeof webContents.focus !== 'function') return;
  webContents.focus();
});

ipcMain.on('mineradio-full-desktop-pointer-route', (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return;
  if (!fullDesktopModeRuntime) return;
  fullDesktopModeRuntime.updatePointerRoute({
    overSoftwareUi: payload && payload.overSoftwareUi === true,
    overDesktopControls: payload && payload.overDesktopControls === true,
  }, 'renderer-pointer-route');
});

ipcMain.handle('full-desktop-status', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, enabled: false, error: 'DESKTOP_MODE_UNTRUSTED_SENDER' };
  if (!fullDesktopModeRuntime) return { ok: false, enabled: false, error: 'FULL_DESKTOP_NOT_INITIALIZED' };
  return { ok: true, ...fullDesktopModeRuntime.getStatus('renderer-status') };
});

ipcMain.handle('full-desktop-enable', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'DESKTOP_MODE_UNTRUSTED_SENDER' };
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'NO_MAIN_WINDOW' };
  try {
    const result = await enableFullDesktopMode(mainWindow, {});
    return result;
  } catch (e) {
    return { ok: false, error: e.message || 'FULL_DESKTOP_ENABLE_FAILED' };
  }
});

ipcMain.handle('full-desktop-disable', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'DESKTOP_MODE_UNTRUSTED_SENDER' };
  try {
    const result = await disableFullDesktopMode('renderer-disable');
    return result;
  } catch (e) {
    return { ok: false, error: e.message || 'FULL_DESKTOP_DISABLE_FAILED' };
  }
});

// ========== Login Easter Egg IPC handlers ==========

ipcMain.handle('mineradio-login-easter-egg-status', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', unlocked: false };
  if (!loginEasterEggGate) return { ok: false, error: 'LOGIN_EASTER_EGG_NOT_INITIALIZED', unlocked: false };
  return loginEasterEggGate.publicStatus();
});

ipcMain.handle('mineradio-login-easter-egg-unlock', async (event, value) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', unlocked: false };
  if (!loginEasterEggGate) return { ok: false, error: 'LOGIN_EASTER_EGG_NOT_INITIALIZED', unlocked: false };
  return loginEasterEggGate.unlock(value);
});

ipcMain.handle('mineradio-login-easter-egg-reset', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', unlocked: false };
  if (!loginEasterEggGate) return { ok: false, error: 'LOGIN_EASTER_EGG_NOT_INITIALIZED', unlocked: false };
  return loginEasterEggGate.resetForReplay(() => clearAllProviderLoginState('renderer-replay-reset'));
});

// ========== Desktop Icon IPC handlers ==========

ipcMain.handle('mineradio-desktop-icon-probe', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await desktopIconShape().probeDesktopIcons();
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-desktop-icon-apply-shape', async (event, shape) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await desktopIconShape().applyDesktopIconShape(shape);
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-desktop-icon-clear-shape', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    return await desktopIconShape().clearDesktopIconShape();
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-wallpaper-engine-open-project-details', async (event, payload = {}) => {
  try {
    if (!isTrustedWallpaperEngineIpc(event)) return { ok: false, error: 'WALLPAPER_ENGINE_UNTRUSTED_CALLER' };
    const library = ensureWallpaperEngineLibrary();
    const details = await library.getProjectDetails(String(payload && payload.id || ''));
    const workshopId = String(details && details.workshopId || '');
    if (!/^\d{5,32}$/.test(workshopId)) {
      return { ok: false, error: 'WALLPAPER_ENGINE_WORKSHOP_DETAILS_UNAVAILABLE' };
    }
    const webUrl = 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + workshopId;
    await shell.openExternal(webUrl);
    return { ok: true, opened: 'web-workshop', workshopId };
  } catch (error) {
    return { ok: false, error: error.message || 'WALLPAPER_ENGINE_OPEN_PROJECT_DETAILS_FAILED' };
  }
});

ipcMain.handle('mineradio-open-update-installer', async (event, filePath) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    const target = path.resolve(String(filePath || ''));
    const updateDir = path.resolve(getUpdateDownloadDir());
    if (!target || !target.startsWith(updateDir + path.sep)) {
      return { ok: false, error: 'INVALID_UPDATE_PATH' };
    }
    if (!fs.existsSync(target)) return { ok: false, error: 'UPDATE_FILE_MISSING' };
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'OPEN_UPDATE_FAILED' };
  }
});

// 进程启动时刻：用来判断磁盘上的程序文件是不是在本进程起来之后又被更新过。
// 打包树（dist/Mineradio/resources/app）与源码是两棵树，改完源码不 sync，用户
// 启动 exe 看到的还是旧代码 —— 那种「改了完全没反应」十次有九次是这个原因。
const appProcessStartedAt = Date.now();
ipcMain.handle('mineradio-build-freshness', async () => {
  try {
    const appRoot = app.getAppPath();
    const candidates = ['public/index.html', 'public/desktop-lyrics.html', 'desktop/main.js', 'server.js'];
    let newest = 0;
    let newestFile = '';
    for (const rel of candidates) {
      try {
        const st = await fs.promises.stat(path.join(appRoot, rel));
        if (st.mtimeMs > newest) { newest = st.mtimeMs; newestFile = rel; }
      } catch (e) {}
    }
    return {
      ok: true,
      appRoot,
      startedAt: appProcessStartedAt,
      newest,
      newestFile,
      // 留 2s 余量，避免「启动瞬间刚被拷过」的文件误报
      stale: newest > appProcessStartedAt + 2000,
    };
  } catch (e) {
    return { ok: false, error: e.message || 'BUILD_FRESHNESS_FAILED' };
  }
});

ipcMain.handle('mineradio-restart-app', async () => {
  try {
    app.relaunch();
    app.exit(0);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'RESTART_FAILED' };
  }
});

ipcMain.handle('mineradio-desktop-lyrics-set-enabled', async (event, enabled, payload) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  try {
    if (enabled) {
      createDesktopLyricsWindow(payload || {});
      broadcastDesktopLyricsEnabledState(true);
    } else {
      closeDesktopLyricsWindow();
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'DESKTOP_LYRICS_FAILED' };
  }
});

/* 桌面歌词悬停控制条：只放行三个白名单 action，转发到既有全局热键链路
   （sendGlobalHotkeyAction → 'mineradio-global-hotkey' → executeHotkeyAction），
   主窗口渲染层零改动。 */
const DESKTOP_LYRICS_PLAYBACK_ACTIONS = new Set(['togglePlay', 'prevTrack', 'nextTrack']);
ipcMain.handle('mineradio-desktop-lyrics-playback-action', async (event, action) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  const key = String(action || '');
  if (!DESKTOP_LYRICS_PLAYBACK_ACTIONS.has(key)) {
    return { ok: false, error: 'DESKTOP_LYRICS_ACTION_UNSUPPORTED' };
  }
  sendGlobalHotkeyAction(key);
  return { ok: true, action: key };
});

ipcMain.handle('mineradio-desktop-lyrics-update', async (event, payload) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  try {
    const nextState = { ...desktopLyricsState, ...(payload || {}) };
    if (nextState.enabled) {
      createDesktopLyricsWindow(payload || {});
    } else if (desktopLyricsWindow && !desktopLyricsWindow.isDestroyed()) {
      desktopLyricsState = nextState;
      sendDesktopLyricsState();
    } else {
      desktopLyricsState = nextState;
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'DESKTOP_LYRICS_UPDATE_FAILED' };
  }
});

ipcMain.handle('mineradio-desktop-lyrics-set-pointer-capture', async (event, active) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  try {
    if (active) {
      desktopLyricsPointerCapture = true;
    } else if (!desktopLyricsCursorOverStage() && Date.now() >= desktopLyricsDragUntil) {
      /* 页面报「鼠标走了」时以主进程的光标判断为准：光标确实还在歌词上就别关，
       * 否则拖动过程中会瞬间退回穿透，后续 pointermove 全部丢失。 */
      desktopLyricsPointerCapture = false;
    }
    applyDesktopLyricsMouseBehavior();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'DESKTOP_LYRICS_POINTER_FAILED' };
  }
});

ipcMain.handle('mineradio-desktop-lyrics-set-hot-bounds', async (event, bounds) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  try {
    const left = clampNumber(bounds && bounds.left, -2000, 4000, 0);
    const top = clampNumber(bounds && bounds.top, -2000, 4000, 0);
    const right = clampNumber(bounds && bounds.right, left + 1, 6000, left + 1);
    const bottom = clampNumber(bounds && bounds.bottom, top + 1, 6000, top + 1);
    desktopLyricsHotBounds = { left, top, right, bottom };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'DESKTOP_LYRICS_HOT_BOUNDS_FAILED' };
  }
});

ipcMain.handle('mineradio-desktop-lyrics-set-lock-state', async (event, locked) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  try {
    desktopLyricsState = { ...desktopLyricsState, clickThrough: !!locked };
    if (desktopLyricsState.clickThrough !== false) desktopLyricsPointerCapture = false;
    // 解锁后立刻按光标位置重新判断一次，否则要等下一轮轮询（最多 90ms）才恢复可拖
    syncDesktopLyricsCursorCapture();
    applyDesktopLyricsMouseBehavior();
    broadcastDesktopLyricsLockState();
    return { ok: true, locked: desktopLyricsState.clickThrough !== false };
  } catch (e) {
    return { ok: false, error: e.message || 'DESKTOP_LYRICS_LOCK_FAILED' };
  }
});

/* 拖动一步：只改 x / y，尺寸沿用当前 bounds（高度由行数决定，不属于拖动范围） */
function desktopLyricsDragNextBounds(bounds, dx, dy) {
  return {
    ...bounds,
    x: Math.round(bounds.x + clampNumber(dx, -160, 160, 0)),
    y: Math.round(bounds.y + clampNumber(dy, -160, 160, 0)),
  };
}

/* 真正执行一步拖动，并记录「用户拖到哪里」。
 * 记的是算出来的 next，**不能回读 getBounds()**：Windows 上 SetWindowPos 异步生效，
 * 回读常常还是旧坐标，下一次状态推送就会把窗口拽回拖动起点（表现为「拖一下就弹回去」）。 */
function applyDesktopLyricsDrag(bounds, dx, dy) {
  const next = desktopLyricsDragNextBounds(bounds, dx, dy);
  if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return next;
  // 拖动期间窗口必须一直可接收鼠标：光标稍有偏离热区也不能立刻恢复穿透
  desktopLyricsDragUntil = Date.now() + 700;
  desktopLyricsWindow.setBounds(next, false);
  desktopLyricsDragBounds = next;
  desktopLyricsUserBounds = next;
  saveDesktopLyricsAnchor(desktopLyricsAnchorFromBounds(next));
  return next;
}

ipcMain.handle('mineradio-desktop-lyrics-move-by', async (event, dx, dy) => {
  if (!isTrustedDesktopLyricsIpc(event)) return { ok: false, error: 'DESKTOP_LYRICS_UNTRUSTED_SENDER' };
  try {
    if (!desktopLyricsWindow || desktopLyricsWindow.isDestroyed()) return { ok: false, error: 'NO_DESKTOP_LYRICS_WINDOW' };
    if (desktopLyricsState.clickThrough !== false) return { ok: false, error: 'DESKTOP_LYRICS_LOCKED' };
    /* 拖动会话内必须用累计位置做基准：setBounds 在 Windows 上异步生效，
     * 回读 getBounds() 常常还是上一步的坐标，快速拖会丢掉位移。
     * 距上一步超过 700ms 视为新会话，重新以真实窗口位置为起点。 */
    if (Date.now() >= desktopLyricsDragUntil) desktopLyricsDragBounds = null;
    applyDesktopLyricsDrag(desktopLyricsDragBounds || desktopLyricsWindow.getBounds(), dx, dy);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'DESKTOP_LYRICS_MOVE_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-set-enabled', async (event, enabled, payload) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, enabled: false, error: 'WALLPAPER_UNTRUSTED_SENDER' };
  try {
    const result = enabled
      ? await createWallpaperWindow(payload || {})
      : await closeWallpaperWindow();
    const normalized = result && typeof result === 'object' ? result : { ok: false, enabled: false };
    const status = normalized.status
      || (desktopStageWindowRuntime ? desktopStageWindowRuntime.getStatus('wallpaper-set') : { enabled: false });
    return { ...normalized, enabled: normalized.enabled === true || status.enabled === true, status };
  } catch (e) {
    return { ok: false, enabled: false, error: e.message || 'WALLPAPER_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-update', async (event, payload) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'WALLPAPER_UNTRUSTED_SENDER' };
  try {
    wallpaperState = { ...wallpaperState, ...(payload || {}) };
    if (!desktopStageWindowRuntime) return { ok: true, enabled: false, status: { enabled: false } };
    const result = await desktopStageWindowRuntime.update({
      opacity: wallpaperState.opacity,
      frameRate: wallpaperState.frameRate || wallpaperState.wallpaperFps,
    });
    return { ok: true, enabled: result && result.enabled === true, status: result && result.status || { enabled: false } };
  } catch (e) {
    return { ok: false, error: e.message || 'WALLPAPER_UPDATE_FAILED' };
  }
});

ipcMain.handle('mineradio-wallpaper-get-status', async (event) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, enabled: false, error: 'WALLPAPER_UNTRUSTED_SENDER' };
  const status = desktopStageWindowRuntime
    ? desktopStageWindowRuntime.getStatus('renderer-query')
    : { enabled: false, supported: process.platform === 'win32' };
  return {
    ok: true,
    status: {
      ...status,
      recoveryTrayAvailable: !!tray,
      escapeShortcutRegistered: false,
    },
  };
});

/* 播放状态镜像：主窗口每秒把「同一首歌同一秒」推给效果层窗口。
 * 只允许主窗口发；效果层窗口自己不能改主窗口状态。 */
ipcMain.handle('mineradio-stage-session', async (event, session) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'STAGE_UNTRUSTED_SENDER' };
  if (!desktopStageWindowRuntime) return { ok: false, error: 'STAGE_NOT_INITIALIZED' };
  try {
    desktopStageWindowRuntime.setSession(session || null);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message || 'STAGE_SESSION_FAILED' };
  }
});

/* 效果层页面加载完成或从后台恢复：把当前会话再发一遍（页面可能错过了首帧那条）。 */
ipcMain.handle('mineradio-stage-ready', async (event) => {
  if (!isTrustedStageIpc(event)) return { ok: false, error: 'STAGE_UNTRUSTED_SENDER' };
  if (!desktopStageWindowRuntime) return { ok: false, error: 'STAGE_NOT_INITIALIZED' };
  desktopStageWindowRuntime.sendState('stage-ready');
  desktopStageWindowRuntime.sendSession('stage-ready');
  /* 让主窗口立刻补一条 full：效果层刚加载完时手上没有任何曲目上下文，
   * 只等 15s 的定时刷新会让桌面先空十几秒（实测 12s 才出声）。 */
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    try { mainWindow.webContents.send('mineradio-stage-window-ready'); } catch (_) {}
  }
  return { ok: true, status: desktopStageWindowRuntime.getStatus('stage-ready') };
});

// ========== 启动状态记录 / 错误日志 / 闪屏重试 ==========

function startupErrorText(error) {
  if (!error) return 'UNKNOWN_ERROR';
  if (typeof error === 'string') return error;
  return String(error.stack || error.message || error);
}

function resolveStartupErrorCode(context, error) {
  const text = `${context || ''}\n${startupErrorText(error)}`;
  if (/EADDRINUSE|address already in use|listen EADDRINUSE|端口/i.test(text)) return 'MR-BOOT-SERVER-PORT';
  if (/waitForServer|server|ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(text)) return 'MR-BOOT-SERVER-START';
  if (/loadURL|ERR_FAILED|ERR_ABORTED|navigation|did-fail-load/i.test(text)) return 'MR-BOOT-WINDOW-LOAD';
  if (/ReferenceError|TypeError|is not defined|Cannot read/i.test(text)) return 'MR-BOOT-MAIN-RUNTIME';
  if (/EPERM|EACCES|access is denied|permission/i.test(text)) return 'MR-BOOT-PERMISSION';
  if (/gpu|angle|d3d|webgl/i.test(text)) return 'MR-BOOT-GPU';
  if (/second/i.test(context || '')) return 'MR-BOOT-SECOND-INSTANCE';
  if (/activate/i.test(context || '')) return 'MR-BOOT-ACTIVATE';
  return 'MR-BOOT-MAIN';
}

function startupErrorLogPath() {
  try {
    return path.join(app.getPath('userData'), STARTUP_ERROR_LOG_FILE);
  } catch (_) {
    return path.join(__dirname, '..', STARTUP_ERROR_LOG_FILE);
  }
}

function writeStartupState(phase, detail = {}) {
  try {
    const now = Date.now();
    startupState = {
      ...startupState,
      ...detail,
      pid: process.pid,
      phase: String(phase || 'unknown'),
      updatedAt: now,
      events: (startupState.events || []).concat({ phase: String(phase || 'unknown'), at: now, ...detail }).slice(-32),
    };
    const file = path.join(app.getPath('userData'), STARTUP_STATE_FILE);
    const tempFile = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tempFile, JSON.stringify(startupState, null, 2), 'utf8');
    fs.renameSync(tempFile, file);
    return true;
  } catch (error) {
    console.warn('[StartupState] write skipped:', error.message);
    return false;
  }
}

function writeStartupErrorLog(context, code, error) {
  const file = startupErrorLogPath();
  const detail = startupErrorText(error);
  const reportId = crypto.createHash('sha1')
    .update(`${Date.now()}:${code}:${context}:${detail}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
  const payload = [
    '============================================================',
    `time=${new Date().toISOString()}`,
    `reportId=${reportId}`,
    `code=${code}`,
    `context=${context || 'unknown'}`,
    `app=${APP_NAME}`,
    `version=${APP_VERSION}`,
    `platform=${process.platform}`,
    `arch=${process.arch}`,
    `pid=${process.pid}`,
    `userData=${(() => { try { return app.getPath('userData'); } catch (_) { return ''; } })()}`,
    '',
    detail,
    '',
  ].join('\n');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, payload, 'utf8');
  } catch (e) {
    console.warn('[StartupError] log write failed:', e.message);
  }
  return { file, reportId };
}

function startupStageLabel(context) {
  const value = String(context || '').toLowerCase();
  if (value.includes('second')) return '重复启动/唤醒已有窗口';
  if (value.includes('activate')) return '系统激活/恢复窗口';
  if (value.includes('server')) return '本地服务启动';
  if (value.includes('load')) return '主窗口加载';
  return '主窗口创建';
}

function buildStartupErrorMessage(context, code, logInfo, error) {
  const detail = startupErrorText(error);
  const reason = String((error && error.message) || error || '未知错误').split(/\r?\n/)[0].slice(0, 360);
  return [
    `错误代码：${code}`,
    `报告编号：${logInfo.reportId}`,
    `启动阶段：${startupStageLabel(context)}`,
    `简短原因：${reason || '未知错误'}`,
    '',
    '请把错误代码和报告编号发给开发者。',
    `日志文件：${logInfo.file}`,
    '',
    '详细信息：',
    detail.slice(0, 1400),
  ].join('\n');
}

function reportWindowCreationFailure(context, error) {
  /* 已经成功启动过就不是「启动失败」：壁纸模式重建窗口会重走 createWindow，
   * 期间 startupCompleted 被重置为 false，这条路径上的任何异常都不该拉起错误框、
   * 更不该销毁窗口后 app.quit()。只落日志，让人能从 startup-error.log 里查到。 */
  if (appEverStarted) {
    const code = resolveStartupErrorCode(context, error);
    try { writeStartupErrorLog(`${context} (post-startup, not fatal)`, code, error); } catch (_) {}
    console.error(`[${code}] ${context} (post-startup, not fatal):`, error);
    return;
  }
  const code = resolveStartupErrorCode(context, error);
  const logInfo = writeStartupErrorLog(context, code, error);
  writeStartupState('failed', { context: String(context || ''), code, error: startupErrorText(error).slice(0, 1200) });
  console.error(`[${code}] ${context} window creation failed:`, error);
  if (!startupErrorReported) {
    startupErrorReported = true;
    try {
      dialog.showErrorBox(`Mineradio 启动失败 (${code})`, buildStartupErrorMessage(context, code, logInfo, error));
    } catch (_) {}
  }
  if (!startupCompleted) {
    const failedWindow = mainWindow;
    mainWindow = null;
    if (failedWindow && !failedWindow.isDestroyed()) {
      try { failedWindow.destroy(); } catch (_) {}
    }
    setImmediate(() => app.quit());
  }
}

function bindStartupFailureHandlers() {
  process.on('uncaughtException', (error) => {
    // 冷启动阶段才把异常当「启动失败」；跑起来之后的偶发异常只记日志，
    // 绝不能因为一次请求处理出错就把用户的播放器和窗口一起收掉。
    if (startupCompleted || appEverStarted) {
      console.error('[UncaughtException]', error);
      return;
    }
    reportWindowCreationFailure('Uncaught exception', error);
  });
  process.on('unhandledRejection', (reason) => {
    if (startupCompleted || appEverStarted) {
      console.error('[UnhandledRejection]', reason);
      return;
    }
    reportWindowCreationFailure('Unhandled rejection', reason instanceof Error ? reason : new Error(String(reason)));
  });
}

bindStartupFailureHandlers();

function showMainWindowSafely(win, reason) {
  if (!win || win.isDestroyed()) return false;
  if (win.__mineradioStartupShowTimer) {
    clearTimeout(win.__mineradioStartupShowTimer);
    win.__mineradioStartupShowTimer = null;
  }
  ensureMainWindowInsideDisplay(win);
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  /* 以前每次显示都会把缩放重置成 100%，现在按用户设置应用；
   * 缩放值来自 ui-zoom.json，重启与页面重载都保留。 */
  applyMainWindowZoom(win);
  sendWindowState(win);
  if (!startupState.windowVisibleAt) {
    writeStartupState('window-visible', { windowVisibleAt: Date.now(), visibleReason: String(reason || '') });
  }
  if (reason) console.log('[StartupWindow] visible:', reason);
  return true;
}

async function ensureLocalServerStarted() {
  if (localServer && localServer.listening) return localServer;
  if (localServerStartPromise) return localServerStartPromise;
  localServerStartPromise = (async () => {
    const port = await withStartupTimeout(findOpenPort(3000), 5000, 'findOpenPort');
    mainServerPort = port;

    process.env.HOST = '127.0.0.1';
    process.env.PORT = String(port);
    // 注意: app.setPath('cache', ...) 会篡改 app.getPath('appData') 和 app.getPath('userData')，
    // 导致它们指向 Chromium 缓存目录（会被清理）。用 setPath 之前保存的真实 appData 作为稳定路径。
    const _stableUserData = path.join(_REAL_APP_DATA, 'Mineradio');
    try { fs.mkdirSync(_stableUserData, { recursive: true }); } catch (_) {}
    process.env.COOKIE_FILE = path.join(_stableUserData, '.cookie');
    process.env.QQ_COOKIE_FILE = path.join(_stableUserData, '.qq-cookie');
    process.env.KUGOU_COOKIE_FILE = path.join(_stableUserData, '.kugou-cookie');
    process.env.QISHUI_COOKIE_FILE = path.join(_stableUserData, '.qishui-cookie');
    process.env.QISHUI_TOKEN_FILE = path.join(_stableUserData, '.qishui-token');
    process.env.QISHUI_QR_CONFIG_FILE = path.join(_stableUserData, '.qishui-qr-login.json');
    /* asar 化后 __dirname 在 app.asar 内部（只读），server.js 的这条默认路径
     * 会写失败。必须指到用户数据区 —— 与 cookie 同一批，在 require(server.js) 之前。 */
    process.env.CUEFIELD_FEEDBACK_FILE = path.join(_stableUserData, 'cuefield-feedback.jsonl');
    process.env.SPOTIFY_TOKEN_FILE = path.join(_stableUserData, '.spotify-token.json');
    if (!process.env.SPOTIFY_CONFIG_FILE) {
      process.env.SPOTIFY_CONFIG_FILE = path.join(_stableUserData, '.spotify-credentials.json');
    }
    process.env.LLM_SECRET_FILE = path.join(_stableUserData, '.llm-secret.dat');
    process.env.LLM_CONFIG_FILE = path.join(_stableUserData, '.llm-config.json');
    // 桌面宠物（Petdex 精灵表）落盘目录：跟着 userData 走，避免写进安装目录
    process.env.MINERADIO_PET_DIR = path.join(_stableUserData, 'pets');
    process.env.MINERADIO_LOGIN_EASTER_EGG_GATE_FILE = path.join(_stableUserData, LOGIN_EASTER_EGG_STATE_FILE);
    process.env.MINERADIO_LOGIN_EASTER_EGG_GATE_VERSION = LOGIN_EASTER_EGG_GATE_VERSION;
    process.env.MINERADIO_UPDATE_DIR = (cacheSettings && cacheSettings.updatesPath) || getUpdateDownloadDir();
    process.env.MINERADIO_BEAT_CACHE_DIR = (cacheSettings && cacheSettings.beatmapsPath) || path.join(_stableUserData, 'beatmaps');
    // 迁移: 如果旧的 userData (被 setPath('cache') 篡改的 Chromium 缓存目录) 里有 cookie 文件，搬到稳定路径
    try {
      const _wrongUserData = app.getPath('userData');
      if (_wrongUserData && _wrongUserData !== _stableUserData) {
        ['.cookie', '.qq-cookie', '.kugou-cookie', '.qishui-cookie', '.qishui-token', '.spotify-token.json', '.spotify-credentials.json', LOGIN_EASTER_EGG_STATE_FILE].forEach((fn) => {
          const _old = path.join(_wrongUserData, fn);
          const _new = path.join(_stableUserData, fn);
          if (fs.existsSync(_old) && !fs.existsSync(_new)) {
            fs.copyFileSync(_old, _new);
          }
        });
      }
    } catch (_) {}
    if (!process.env.MINERADIO_API_TOKEN) {
      process.env.MINERADIO_API_TOKEN = crypto.randomBytes(32).toString('hex');
    }
    mineradioApiToken = process.env.MINERADIO_API_TOKEN;

    // 旧 cookie 文件迁移到 userData 目录
    try {
      const legacyQQCookie = path.join(__dirname, '..', '.qq-cookie');
      if (fs.existsSync(legacyQQCookie)) {
        if (!fs.existsSync(process.env.QQ_COOKIE_FILE)) {
          fs.copyFileSync(legacyQQCookie, process.env.QQ_COOKIE_FILE);
        }
        fs.unlinkSync(legacyQQCookie);
      }
      const legacyKugouCookie = path.join(__dirname, '..', '.kugou-cookie');
      if (fs.existsSync(legacyKugouCookie)) {
        if (!fs.existsSync(process.env.KUGOU_COOKIE_FILE)) {
          fs.copyFileSync(legacyKugouCookie, process.env.KUGOU_COOKIE_FILE);
        }
        fs.unlinkSync(legacyKugouCookie);
      }
      const legacyQishuiCookie = path.join(__dirname, '..', '.qishui-cookie');
      if (fs.existsSync(legacyQishuiCookie)) {
        if (!fs.existsSync(process.env.QISHUI_COOKIE_FILE)) {
          fs.copyFileSync(legacyQishuiCookie, process.env.QISHUI_COOKIE_FILE);
        }
        fs.unlinkSync(legacyQishuiCookie);
      }
      const legacyQishuiToken = path.join(__dirname, '..', '.qishui-token');
      if (fs.existsSync(legacyQishuiToken)) {
        if (!fs.existsSync(process.env.QISHUI_TOKEN_FILE)) {
          fs.copyFileSync(legacyQishuiToken, process.env.QISHUI_TOKEN_FILE);
        }
        fs.unlinkSync(legacyQishuiToken);
      }
    } catch (e) {
      console.warn('Cookie migration skipped:', e.message);
    }

    // 旧 Spotify token 文件迁移
    try {
      const legacySpotifyToken = path.join(__dirname, '..', '.spotify-token.json');
      if (fs.existsSync(legacySpotifyToken)) {
        if (!fs.existsSync(process.env.SPOTIFY_TOKEN_FILE)) {
          fs.copyFileSync(legacySpotifyToken, process.env.SPOTIFY_TOKEN_FILE);
        }
        fs.unlinkSync(legacySpotifyToken);
      }
      const spotifyConfigTarget = process.env.SPOTIFY_CONFIG_FILE;
      const legacySpotifyConfigFiles = [
        path.join(__dirname, '..', '.spotify-credentials.json'),
        path.join(__dirname, '..', 'spotify-credentials.json'),
      ];
      for (const legacySpotifyConfig of legacySpotifyConfigFiles) {
        if (spotifyConfigTarget && fs.existsSync(legacySpotifyConfig) && !fs.existsSync(spotifyConfigTarget)) {
          fs.copyFileSync(legacySpotifyConfig, spotifyConfigTarget);
          break;
        }
      }
    } catch (e) {
      console.warn('Spotify token migration skipped:', e.message);
    }

    // 初始化 Login Easter Egg Gate
    if (loginEasterEggGate) {
      await initializeLoginEasterEggGate();
    }

    const serverModulePath = path.join(__dirname, '..', 'server.js');
    try { delete require.cache[require.resolve(serverModulePath)]; } catch (_) {}
    localServer = require(serverModulePath);

    // cookie 加密存储（secret-store/safeStorage；写入失败即放弃落盘，不留明文兜底）
    if (localServer && typeof localServer.configureCookieStorage === 'function') {
      const secretStore = require('./secret-store');
      const _cookieDebugLogPath = path.join(_stableUserData, 'cookie-debug.log');
      /* 调试日志挂在 cookie 读写回调上（登录/刷新路径），同步 statSync + appendFileSync
       * 会把主进程事件循环按住。改成异步 append + 内存字节计数，限幅仍是 512KB。 */
      let _cookieLogBytes = 0;
      try { _cookieLogBytes = fs.statSync(_cookieDebugLogPath).size; } catch (_) {}
      const _cookieLog = (msg) => {
        try {
          const line = '[' + new Date().toISOString() + '] [main] ' + msg + '\n';
          const lineBytes = Buffer.byteLength(line, 'utf8');
          if (_cookieLogBytes + lineBytes > 512 * 1024) {
            _cookieLogBytes = lineBytes;
            fs.writeFile(_cookieDebugLogPath, line, 'utf8', () => {});
            return;
          }
          _cookieLogBytes += lineBytes;
          fs.appendFile(_cookieDebugLogPath, line, 'utf8', () => {});
        } catch (_) {}
      };
      _cookieLog('configureCookieStorage setup starting, realAppData=' + _REAL_APP_DATA + ' stableUserData=' + _stableUserData + ' wrongUserData=' + app.getPath('userData'));
      _cookieLog('KUGOU_COOKIE_FILE=' + process.env.KUGOU_COOKIE_FILE);
      _cookieLog('safeStorage available=' + (secretStore && typeof require('electron').safeStorage !== 'undefined' ? require('electron').safeStorage.isEncryptionAvailable() : 'unknown'));
      localServer.configureCookieStorage(
        (file) => {
          const val = secretStore.readSecretFile(file);
          _cookieLog('readFn: file=' + file + ' len=' + (val || '').length);
          return val;
        },
        (file, content) => {
          const value = String(content || '');
          _cookieLog('writeFn: file=' + file + ' contentLen=' + value.length);
          if (!file) { _cookieLog('writeFn: no file path, abort'); return; }
          if (!value) {
            _cookieLog('writeFn: empty content, deleting file if exists');
            try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
            return;
          }
          // 1) 加密写入（fail-closed：写不成就报错并放弃落盘，绝不退回明文）
          try {
            secretStore.writeSecretFile(file, content);
            // 2) 验证文件确实写入了
            if (fs.existsSync(file) && fs.statSync(file).size > 0) {
              _cookieLog('writeFn: encrypted write OK, size=' + fs.statSync(file).size);
              return;
            }
            _cookieLog('writeFn: encrypted write returned but file missing/empty');
            console.error('[Cookie] encrypted write produced no file, credential NOT persisted:', file);
          } catch (e) {
            // 加密不可用（safeStorage 未就绪）时不再写明文兜底：明文凭据落盘会让
            // 加密彻底失去意义，也会被任何本地进程直接读走。本次会话仍在内存中有效。
            _cookieLog('writeFn: encrypted write threw: ' + e.message + ' — refusing plaintext fallback');
            console.error('[Cookie] encrypted write failed, credential NOT persisted:', file, e.message);
          }
        },
      );
      [process.env.COOKIE_FILE, process.env.QQ_COOKIE_FILE, process.env.KUGOU_COOKIE_FILE, process.env.QISHUI_COOKIE_FILE].forEach((file) => {
        if (!file) return;
        try {
          const value = secretStore.readSecretFile(file);
          if (value) secretStore.writeSecretFile(file, value);
        } catch (e) {
          _cookieLog('migration skipped for ' + file + ': ' + e.message);
          console.warn('Cookie encryption migration skipped:', file, e.message);
        }
      });
      _cookieLog('configureCookieStorage setup done');
    }

    if (localServer && typeof localServer.startHttpServer === 'function') {
      localServer.startHttpServer();
    }
    await waitForServer(localServer, STARTUP_SERVER_TIMEOUT_MS);
    await waitForLocalHttpReady(port, STARTUP_HTTP_TIMEOUT_MS);
    writeStartupState('server-ready', { serverReadyAt: Date.now(), port });
    return localServer;
  })().catch((error) => {
    if (localServer && localServer.close) {
      try { localServer.close(); } catch (_) {}
    }
    localServer = null;
    mainServerPort = 0;
    throw error;
  }).finally(() => {
    localServerStartPromise = null;
  });
  return localServerStartPromise;
}

/* 导航超时后先判断「页面是不是其实已经能用了」。
 *
 * 为什么需要：win.loadURL() 的 promise 依赖 did-finish-load，实测有概率在页面
 * 早已 load（loadEventEnd 4.5s、核心模块就绪）之后仍不落地。旧逻辑一到 15s 就
 * stop() + 回填启动页 + 用 startupAttempt=2 重新导航，等于把已经开始的播放整条
 * 打断（2026-11-21 流畅度测试：第 15.4s 正在播的音频被换页）。
 * 这里只在「URL 仍是本次导航目标 + 核心模块已就绪」时认账，避免把 403/白页
 * 当成成功而不重试。
 */
async function mainPageUsableAfterNavigation(win, targetUrl) {
  try {
    if (!win || win.isDestroyed() || !targetUrl) return false;
    const current = String(win.webContents.getURL() || '');
    if (!current || current.split('?')[0] !== String(targetUrl).split('?')[0]) return false;
    const probe = await Promise.race([
      win.webContents.executeJavaScript(
        '(function(){ try { return { ready: !!window.__mineradioCoreModulesReady }; } catch (e) { return { ready: false }; } })()',
        true,
      ),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    if (!probe) return false;
    /* 只认 __mineradioCoreModulesReady。曾经加过「readyState complete + .desktop-shell」的
     * 兜底，但 desktop-shell 是 index.html 的静态 class：把 index-loader.js 拿掉后页面
     * 仍然是 complete + desktop-shell，兜底会把一个模块全没加载的壳页认成可用（实测
     * 反向用例：启动卡在空壳却记 ready）。宁可多重试一次，也不要把壳页当成功。 */
    return probe.ready === true;
  } catch (_) {
    return false;
  }
}

async function loadMainWindowWithRetry(win, extraQuery = '') {
  const port = mainServerPort || process.env.PORT || 3000;
  const baseUrl = `http://127.0.0.1:${port}`;
  // 首页是唯一注入明文 API_TOKEN 的响应，服务端因此要求它自带 token（防「GET / 即拿 token」）。
  // 渲染进程用 query 携带：token 只在这次导航的 URL 里，页面脚本照旧读 window.__MINERADIO_API_TOKEN__。
  const tokenQuery = mineradioApiToken ? `&token=${encodeURIComponent(mineradioApiToken)}` : '';
  /* extraQuery 用来把「这次启动是不是舞台态」带给页面：index.html 的 head 内联脚本
     在第一次绘制之前就读它，直接给 <html> 加 wp-stage —— 壁纸模式因此从首帧起就没有
     chrome，不存在「先画整个播放器再藏起来」那一下闪烁。 */
  const extra = extraQuery ? String(extraQuery) : '';
  let lastError = null;
  /* 每次 attempt 的真实失败原因。只留 lastError 会把 attempt 1 的超时信息覆盖成
   * attempt 2 的 ERR_FAILED，用户看到的错误框里就只剩「导航被取消」这种二次症状。 */
  const attemptErrors = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (!win || win.isDestroyed()) throw new Error('Main BrowserWindow was destroyed before navigation');
    const targetUrl = `${baseUrl}/?startupAttempt=${attempt}&startupAt=${Date.now()}${tokenQuery}${extra}`;
    try {
      writeStartupState('navigation-attempt', { navigationAttempt: attempt, navigationAt: Date.now(), targetUrl });
      await withStartupTimeout(
        win.loadURL(targetUrl),
        STARTUP_NAVIGATION_TIMEOUT_MS,
        `loadURL attempt ${attempt}`,
        () => { try { win.webContents.stop(); } catch (_) {} },
      );
      return targetUrl;
    } catch (error) {
      lastError = error;
      attemptErrors.push(`#${attempt} ${String((error && (error.code || error.message)) || error).slice(0, 160)}`);
      console.warn(`[StartupWindow] navigation attempt ${attempt} promise rejected:`, error.message || error);
      /* 重试前认账：页面已就绪就别换页。多等 1.5s 也比重载掉一次播放便宜。 */
      if (await mainPageUsableAfterNavigation(win, targetUrl)) {
        writeStartupState('navigation-timeout-but-usable', {
          navigationAttempt: attempt,
          usableAt: Date.now(),
          note: 'loadURL promise 未落地，但页面已就绪，跳过重载',
        });
        console.warn('[StartupWindow] navigation promise timed out but page is usable; skip reload');
        return targetUrl;
      }
      writeStartupState('navigation-retry', { navigationAttempt: attempt, retryAt: Date.now(), lastNavigationError: String(error && error.message || error) });
      try { win.webContents.stop(); } catch (_) {}
      /* stop() 会清掉当前帧，透明窗口立刻变白窗——回填启动页保住深色首屏。
       * 这里必须 await：loadFile 是异步导航，不 await 就会和下一次 loadURL 抢同一个
       * webContents —— 第二次导航被它取消，报 ERR_FAILED (-2)，最终错误框里只剩下
       * 这个二次症状（实测 2026-11-22：attempt 1 超时 15s + attempt 2 ERR_FAILED）。
       * 回填只是视觉保底，失败/超时都不阻塞重试。 */
      try {
        await withStartupTimeout(
          win.loadFile(path.join(__dirname, 'startup.html')),
          3000,
          'startup-placeholder',
          () => { try { win.webContents.stop(); } catch (_) {} },
        );
      } catch (_) {}
      if (attempt < 2) await startupDelay(500);
    }
  }
  const history = attemptErrors.length > 1 ? ` | attempts: ${attemptErrors.join(' ; ')}` : '';
  const error = new Error(`loadURL failed after retry: ${startupErrorText(lastError)}${history}`);
  error.code = (lastError && lastError.code) || 'MINERADIO_NAVIGATION_FAILED';
  throw error;
}

// DevTools 只在开发态或用 MINERADIO_DEVTOOLS=1 显式请求时开放。
// 打包后常开 DevTools 会暴露调试协议入口（renderer 侧可用 --remote-debugging 类手段挂接）。
function devToolsEnabled() {
  if (process.env.MINERADIO_DEVTOOLS === '1') return true;
  return !app.isPackaged;
}

// createWindow() 是长异步流程（等本地 server 启动 + 页面加载重试，可达数十秒）。
// 这段时间里 second-instance / activate 都可能再次触发创建：并发执行会让后来的
// mainWindow 覆盖前一个引用，留下无法再引用的孤儿窗口并重复注册监听。
// 用同一个 Promise 去重，让所有入口共享一次创建。
let mainWindowCreationPromise = null;
function ensureMainWindowCreated() {
  if (mainWindowCreationPromise) return mainWindowCreationPromise;
  mainWindowCreationPromise = createWindow()
    .finally(() => { mainWindowCreationPromise = null; });
  return mainWindowCreationPromise;
}

async function createWindow(options = {}) {
  htmlFullscreenActive = false;
  windowFullscreenActive = false;
  startupCompleted = false;
  startupState = {
    pid: process.pid,
    runtimeName: APP_NAME,
    startedAt: Date.now(),
    phase: 'window-create-start',
    events: [],
  };

  const initialBounds = getWindowedBounds();

  /* 主窗口只有这一种形态：可缩放、带阴影、透明圆角壳。
   * 壁纸模式不再重建它 —— 效果是另一张独立窗口（desktop/desktop-stage-window.js），
   * 所以这里不需要 wallpaper 分支，也不再有「壁纸窗口不能透明」的约束。 */
  mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: MIN_WINDOWED_WIDTH,
    minHeight: MIN_WINDOWED_HEIGHT,
    show: false,
    frame: false,
    fullscreen: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    autoHideMenuBar: true,
    title: APP_NAME,
    icon: APP_ICON_ICO,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      // 生产构建（packaged）默认关闭 DevTools；需调试时设 MINERADIO_DEVTOOLS=1
      devTools: devToolsEnabled(),
    },
  });

  const win = mainWindow;
  writeStartupState('window-created', { windowCreatedAt: Date.now() });

  // Watchdog：即使 server 启动慢或 ready-to-show 不触发，3.5 秒后也强制显示窗口
  win.__mineradioStartupShowTimer = setTimeout(() => {
    if (!startupCompleted) showMainWindowSafely(win, 'watchdog');
  }, STARTUP_SHOW_WATCHDOG_MS);

  // 先加载闪屏，让窗口立刻有内容（server 还没起来时不白屏）
  const startupShell = path.join(__dirname, 'startup.html');
  if (fs.existsSync(startupShell)) {
    win.loadFile(startupShell).catch((error) => {
      if (!/ERR_ABORTED|ERR_FAILED/i.test(String(error && error.message || error))) {
        console.warn('[StartupWindow] startup shell skipped:', error.message || error);
      }
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(url).catch(() => {});
      }
    } catch (e) {}
    return { action: 'deny' };
  });

  // 阻止渲染进程内导航到外部站点（window.location 跳转 / 链接点击）。
  // 仅放行本地 file:// 与本地 server (127.0.0.1/localhost)，其余外部导航拒绝并转交系统浏览器。
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') {
        // file:// 仅放行应用自身目录内的页面。渲染进程一旦失陷，若能导航到任意本地 HTML，
        // preload 会随新文档重新执行，等于把全部 desktopWindow IPC 再暴露一遍。
        try {
          const appRoot = path.resolve(app.getAppPath ? app.getAppPath() : __dirname);
          let target = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
          if (/^[a-zA-Z]:[\\/]/.test(target)) target = target.replace(/\//g, path.sep);
          const resolved = path.resolve(appRoot, target);
          if (resolved === appRoot || resolved.startsWith(appRoot + path.sep)) return;
        } catch (e) {}
        event.preventDefault();
        return;
      }
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          /^(127\.0\.0\.1|localhost)(:|$)/.test(parsed.host)) return;
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
    } catch (e) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    sendWindowState(mainWindow);
    /* 壁纸模式是「销毁重建窗口 + 页面重载」实现的，缩放必须在每次加载完成后重放，
     * 否则切一次壁纸模式就回到 100%。 */
    applyMainWindowZoom(mainWindow);
    try { ensureUserPluginDir(); } catch (_) {}
  });

  // 首帧合成完成后才显示：透明窗口在未绘制状态下 show 会白屏（dom-ready 早于首帧）
  mainWindow.webContents.once('ready-to-show', () => {
    if (!startupCompleted) showMainWindowSafely(win, 'ready-to-show');
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    /* 只认主框架的失败。这个事件对 iframe / 子框架同样会触发，
     * 以前任何一张封面、任何一个子框架取不到都把整页换成 startup.html ——
     * 壁纸模式下那就是「舞台突然变成开屏动画」，且此时 startupCompleted 刚被
     * createWindow 重置为 false，更容易误判成启动失败。 */
    if (isMainFrame === false) return;
    if (!startupCompleted) {
      console.warn('[StartupWindow] did-fail-load:', errorCode, errorDescription, validatedURL || '');
      // 主页面导航失败会清掉当前帧（白窗），立即回填启动页保持深色
      if (String(errorCode).toUpperCase() !== 'ERR_ABORTED') {
        try { win.loadFile(startupShell).catch(() => {}); } catch (_) {}
      }
    }
  });

  // GPU / 渲染进程崩溃检测
  win.webContents.on('render-process-gone', (_event, details) => {
    const reason = (details && details.reason) || 'unknown';
    const exitCode = details && details.exitCode;
    console.error('[StartupWindow] render-process-gone:', reason, 'exitCode=', exitCode);
    // GPU 状态：如果是显卡/raster 侧先挂，这里的 featureStatus 往往已经变成 software/disabled，
    // 是判断「渲染进程自己炸」还是「显卡加速炸」的关键证据。
    let gpuStatus = '';
    try { gpuStatus = JSON.stringify(app.getGPUFeatureStatus()); } catch (_) {}
    if (!startupCompleted) {
      const error = new Error(`renderer process gone: ${reason} exitCode=${exitCode} gpu=${gpuStatus}`);
      writeStartupErrorLog('Renderer process gone', 'MR-BOOT-GPU', error);
    } else {
      // 启动完成后崩溃：立即整理内存 + 延迟重载页面恢复（针对 WebGL context loss 场景）
      // 落盘记录崩溃原因（console.error 重载后即丢失，无法事后诊断）
      writeStartupErrorLog(
        'Renderer crashed after startup (auto-reload)',
        'MR-RENDER-CRASH',
        new Error(`reason=${reason} exitCode=${exitCode} gpu=${gpuStatus}`)
      );
      appMemory.trimAppWorkingSets([process.pid]).catch(() => {});
      // 崩溃风暴保护：短时间内反复崩溃说明是必现条件，固定 800ms 重载会变成无限重启循环，
      // 这里做指数退避并把「循环」本身记下来，避免用户在无证据的情况下看到不停重启。
      mainWindowCrashTimes.push(Date.now());
      while (mainWindowCrashTimes.length && Date.now() - mainWindowCrashTimes[0] > 5 * 60 * 1000) mainWindowCrashTimes.shift();
      const crashCount = mainWindowCrashTimes.length;
      if (crashCount === 3) {
        writeStartupErrorLog(
          'Renderer crash loop (3 crashes within 5 minutes)',
          'MR-RENDER-CRASH-LOOP',
          new Error(`reason=${reason} exitCode=${exitCode} gpu=${gpuStatus}`)
        );
      }
      const reloadDelay = crashCount <= 1 ? 800 : Math.min(800 * Math.pow(2, crashCount - 1), 8000);
      if (win && !win.isDestroyed()) {
        setTimeout(() => {
          try {
            if (win && !win.isDestroyed()) {
              win.webContents.reload();
            }
          } catch (_) {}
        }, reloadDelay);
      }
    }
  });

  win.on('unresponsive', () => {
    console.warn('[StartupWindow] main window unresponsive');
    // 用户能感知到的「卡顿」大部分发生在这里；落盘以便和崩溃记录对照（是否卡顿后必崩）。
    try {
      writeStartupErrorLog('Main window unresponsive', 'MR-WINDOW-UNRESPONSIVE', new Error('unresponsive'));
    } catch (_) {}
  });

  win.on('responsive', () => {
    console.warn('[StartupWindow] main window responsive again');
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    /* 2026-11-21 起壁纸模式不再吞 Esc：播放器窗口与任务栏条目保留、界面随时可用，
     * 退出走界面上的开关。这里原本的「Esc 退出壁纸」分支已按用户要求删除，
     * 只留下面的全屏 Esc 退出与 F12。 */
    if (input.type === 'keyDown' && (input.key === 'Escape' || input.code === 'Escape') && mainWindow.isFullScreen()) {
      event.preventDefault();
      exitFullscreenToWindow(mainWindow);
    }
    // F12 或 Ctrl+Shift+I 打开 DevTools（打包后默认禁用，需 MINERADIO_DEVTOOLS=1）
    if (devToolsEnabled() && input.type === 'keyDown' && (input.code === 'F12' || (input.control && input.shift && (input.key === 'I' || input.key === 'i')))) {
      event.preventDefault();
      if (mainWindow.webContents.isDevToolsOpened()) {
        mainWindow.webContents.closeDevTools();
      } else {
        mainWindow.webContents.openDevTools({ mode: 'detach' });
      }
    }
  });

  mainWindow.once('ready-to-show', () => {
    showMainWindowSafely(win, 'ready-to-show');
  });

  mainWindow.on('maximize', () => sendWindowState(mainWindow));
  mainWindow.on('unmaximize', () => sendWindowState(mainWindow));
  mainWindow.on('minimize', () => sendWindowState(mainWindow));
  mainWindow.on('restore', () => sendWindowState(mainWindow));
  mainWindow.on('show', () => sendWindowState(mainWindow));
  mainWindow.on('hide', () => sendWindowState(mainWindow));
  mainWindow.on('focus', () => sendWindowState(mainWindow));
  mainWindow.on('blur', () => sendWindowState(mainWindow));
  mainWindow.on('move', () => {
    scheduleWindowStateSend(mainWindow);
    scheduleStageWindowFollowDisplay();
  });
  mainWindow.on('resize', () => scheduleWindowStateSend(mainWindow));
  /* 'close' 拦截只在「关闭按钮 = 隐藏到托盘」（closeAction==='tray'）时生效，
     见上面的 mainWindow.on('close')。旧实现把托盘行为绑死在最小化上、
     关闭一律真关，用户既没有选择、也解释不清「窗口没了进程还在」；
     现在两条路径各有独立开关，默认仍然是完全退出。 */
  /* Alt+F4 / 任务栏关闭都走 'close' 事件。设置成「后台托盘」时必须在这里拦，
   * 否则窗口一关就触发 window-all-closed → forceExitApp，等于设置没生效。
   * forceQuitting 期间一律放行：托盘菜单「退出」、关闭按钮选「完全退出」
   * 都是走 forceExitApp，不能被这里顶回去。 */
  mainWindow.on('close', (event) => {
    if (forceQuitting) return;
    if (closeAction !== 'tray') return;
    event.preventDefault();
    try { createOrUpdateTray(); } catch (_) { }
    try { mainWindow.hide(); } catch (_) { }
    try { sendWindowState(mainWindow); } catch (_) { }
  });
  mainWindow.on('closed', () => {
    if (mainWindowStateTimer) {
      clearTimeout(mainWindowStateTimer);
      mainWindowStateTimer = null;
    }
    /* 主窗口关闭 = 用户真的关掉了播放器：把桌面歌词等覆盖窗一起收掉。 */
    closeOverlayWindows();
    mainWindow = null;
  });
  mainWindow.on('enter-full-screen', () => {
    windowFullscreenActive = true;
    sendWindowState(mainWindow);
  });
  mainWindow.on('leave-full-screen', () => {
    windowFullscreenActive = false;
    setTimeout(() => applyWindowedBounds(mainWindow), 50);
  });
  mainWindow.on('enter-html-full-screen', () => {
    htmlFullscreenActive = true;
    sendWindowState(mainWindow);
  });
  mainWindow.on('leave-html-full-screen', () => {
    htmlFullscreenActive = false;
    setTimeout(() => applyWindowedBounds(mainWindow), 50);
  });

  // 等待本地 server 启动（含端口探测、cookie 加密、HTTP 探活）
  await ensureLocalServerStarted();

  // 重试加载主页面（最多 2 次，每次 15 秒超时）
  await loadMainWindowWithRetry(win);
  if (win.isDestroyed()) throw new Error('Main BrowserWindow was destroyed after navigation');

  startupCompleted = true;
  appEverStarted = true;
  showMainWindowSafely(win, 'navigation-complete');
  writeStartupState('ready', { readyAt: Date.now(), port: mainServerPort });
  return win;
}

// ========== 内存管理 IPC + 自动整理 ==========

let memoryAutoTimer = null;
let memoryAutoState = {
  enabled: true,
  intervalMs: 5 * 60 * 1000,   // 默认 5 分钟检查一次
  thresholdPercent: 78,         // 系统内存使用率超过 78% 时触发整理
  lastTrimAt: 0,
};

function startMemoryAutoTrim() {
  if (memoryAutoTimer) clearInterval(memoryAutoTimer);
  if (!memoryAutoState.enabled) return;
  memoryAutoTimer = setInterval(async () => {
    try {
      const snapshot = appMemory.getMemorySnapshot();
      if (snapshot.usedPercent >= memoryAutoState.thresholdPercent) {
        console.log(`[Memory] auto trim triggered: ${snapshot.usedPercent}% used`);
        await appMemory.trimAppWorkingSets([process.pid]);
        memoryAutoState.lastTrimAt = Date.now();
      }
    } catch (e) {
      console.warn('[Memory] auto trim failed:', e.message);
    }
  }, memoryAutoState.intervalMs);
  // 不阻塞退出
  if (memoryAutoTimer.unref) memoryAutoTimer.unref();
}

// 窗口创建成功后启动自动整理
startMemoryAutoTrim();

ipcMain.handle('mineradio-memory-get-snapshot', async () => {
  try {
    return { ok: true, ...appMemory.getMemorySnapshot() };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// 本应用自己的进程树 PID 白名单：主进程 + 主窗口渲染进程 + app metrics 里的
// browser/renderer/gpu/utility 子进程。用于把 trimAppMemory 的入参锁在本应用内，
// 防止渲染进程失陷后对用户态任意进程 EmptyWorkingSet。
function ownProcessPidSet() {
  const pids = new Set([process.pid]);
  try {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && mainWindow.webContents.getOSProcessId) {
      pids.add(mainWindow.webContents.getOSProcessId());
    }
  } catch (_) {}
  try {
    (app.getAppMetrics() || []).forEach((m) => {
      if (!m || !Number.isFinite(m.pid)) return;
      const type = String(m.type || '');
      if (type === 'Browser' || type === 'Renderer' || type === 'GPU' || type === 'Utility' || type === 'Zygote') pids.add(m.pid);
    });
  } catch (_) {}
  return pids;
}

ipcMain.handle('mineradio-memory-trim-app', async (event, pids) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    const own = ownProcessPidSet();
    const requested = Array.isArray(pids)
      ? pids.map((p) => Math.round(Number(p))).filter((p) => Number.isFinite(p) && p > 0 && own.has(p))
      : [];
    // 渲染层传的是 { reason } / [null] 这类「没有具体 PID」的信号，语义是
    // 「整理全部自有进程」。旧实现回退到只 trim 主进程，渲染进程 / GPU /
    // utility 从不参与，按需内存压缩等于半失效。
    const targets = requested.length ? requested : Array.from(own);
    const result = await appMemory.trimAppWorkingSets(targets.length ? targets : [process.pid]);
    memoryAutoState.lastTrimAt = Date.now();
    return result;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-memory-purge-system', async (event, options) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER' };
  try {
    const opts = options || {};
    const result = await systemMemory.purgeSystemMemorySmart(systemMemory.MEMORY_MASK_DEFAULT, {
      manual: true,
      autoElevate: opts.autoElevate === true,
    });
    return result;
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-memory-configure-auto', async (_event, config) => {
  try {
    if (config && typeof config.enabled === 'boolean') memoryAutoState.enabled = config.enabled;
    if (config && Number.isFinite(config.intervalMs) && config.intervalMs >= 60000) memoryAutoState.intervalMs = config.intervalMs;
    if (config && Number.isFinite(config.thresholdPercent) && config.thresholdPercent >= 50 && config.thresholdPercent <= 95) {
      memoryAutoState.thresholdPercent = config.thresholdPercent;
    }
    startMemoryAutoTrim();
    return { ok: true, ...memoryAutoState };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mineradio-set-background-throttling', (event, enabled) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) {
      return { ok: false, error: 'NO_WINDOW' };
    }
    win.webContents.setBackgroundThrottling(!!enabled);
    return { ok: true, enabled: !!enabled };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

ipcMain.handle('mineradio-get-gpu-diagnostics', () => {
  return getGpuDiagnostics();
});

/* ===== 歌词缓存读写 ===== */
ipcMain.handle('mineradio-cache-read-lyric', async (_event, key) => {
  try {
    const file = lyricCacheFilePath(key);
    if (!fs.existsSync(file)) return { ok: true, hit: false };
    const stat = await fs.promises.stat(file);
    if (!stat || stat.size <= 0 || stat.size > LYRIC_CACHE_ENTRY_MAX_BYTES) return { ok: true, hit: false };
    const record = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (!record || record.version !== LYRIC_CACHE_VERSION || !record.payload || typeof record.payload !== 'object') return { ok: true, hit: false };
    fs.promises.utimes(file, new Date(), new Date()).catch(() => {});
    return { ok: true, hit: true, payload: record.payload, cachedAt: record.cachedAt || 0 };
  } catch (error) {
    return { ok: false, hit: false, error: error.message || 'LYRIC_CACHE_READ_FAILED' };
  }
});

ipcMain.handle('mineradio-cache-write-lyric', async (_event, key, payload) => {
  try {
    if (!key || !payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, error: 'INVALID_LYRIC_CACHE_PAYLOAD' };
    const record = { version: LYRIC_CACHE_VERSION, cachedAt: Date.now(), payload };
    const text = JSON.stringify(record);
    if (Buffer.byteLength(text, 'utf8') > LYRIC_CACHE_ENTRY_MAX_BYTES) return { ok: false, error: 'LYRIC_CACHE_ENTRY_TOO_LARGE' };
    await fs.promises.mkdir(cacheSettings.lyricsPath, { recursive: true });
    const file = lyricCacheFilePath(key);
    const temporary = `${file}.tmp`;
    await fs.promises.writeFile(temporary, text, 'utf8');
    await fs.promises.rename(temporary, file);
    pruneLyricCache().catch(() => {});
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message || 'LYRIC_CACHE_WRITE_FAILED' };
  }
});

/* ===== 导出登录 Cookie（明文桌面备份，兼容旧入口） ===== */
ipcMain.handle('mineradio-export-login-cookie', async (event, provider) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', message: '不受信任的调用来源' };
  try {
    const meta = loginCookieExportMeta(provider);
    if (!meta) return { ok: false, error: 'UNKNOWN_PROVIDER', message: '未知平台，无法导出登录 cookie' };
    const mapped = (meta.files || []).filter(Boolean);
    let text = '';
    let source = '';
    for (const file of mapped) {
      try {
        const value = secretStore.readSecretFile(file);
        if (value) {
          text = value;
          source = file;
          break;
        }
      } catch (_) {}
    }
    if (!text) return { ok: false, error: 'COOKIE_NOT_FOUND', message: `${meta.label} 当前没有可导出的登录 cookie` };
    // 明文凭据不写到固定文件名：旧实现每次导出都静默覆盖桌面上的同一份，
    // 既丢历史也让人误以为只有一个副本。加时间戳 + 序号，并用 'wx' 拒绝覆盖。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safeName = String(`${meta.label}_登录cookie_${stamp}.txt`).replace(/[\\/:*?"<>|]+/g, '-');
    const desktopDir = app.getPath('desktop');
    let filePath = path.join(desktopDir, safeName);
    for (let i = 1; fs.existsSync(filePath) && i < 100; i++) {
      filePath = path.join(desktopDir, safeName.replace(/\.txt$/, `_${i}.txt`));
    }
    fs.writeFileSync(filePath, text, { encoding: 'utf8', flag: 'wx' });
    return { ok: true, filePath, source, warning: '该文件包含明文登录凭据，请妥善保管并及时删除' };
  } catch (e) {
    return { ok: false, error: e.message || 'EXPORT_LOGIN_COOKIE_FAILED' };
  }
});

/* ===== 跨设备登录包（口令加密） ===== */
ipcMain.handle('mineradio-export-login-pack', async (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', message: '不受信任的调用来源' };
  try {
    const password = String(payload.password || '');
    const providers = Array.isArray(payload.providers) ? payload.providers : [];
    const built = buildLoginPack({
      providers,
      password,
      loginCookieExportMeta,
      secretStore,
    });
    if (!built.ok) return built;
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showSaveDialog(win || undefined, {
      title: '导出 Mineradio 登录包',
      defaultPath: path.join(app.getPath('desktop'), `Mineradio登录包_${new Date().toISOString().slice(0, 10)}.mineradio-login`),
      filters: [{ name: 'Mineradio Login Pack', extensions: ['mineradio-login'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true };
    fs.writeFileSync(result.filePath, JSON.stringify(built.envelope, null, 2), 'utf8');
    return { ok: true, filePath: result.filePath, providers: built.providers };
  } catch (e) {
    return { ok: false, error: e.message || 'EXPORT_LOGIN_PACK_FAILED' };
  }
});

ipcMain.handle('mineradio-import-login-pack', async (event, payload = {}) => {
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', message: '不受信任的调用来源' };
  try {
    const password = String(payload.password || '');
    const win = BrowserWindow.fromWebContents(event.sender);
    const picked = await dialog.showOpenDialog(win || undefined, {
      title: '导入 Mineradio 登录包',
      properties: ['openFile'],
      filters: [{ name: 'Mineradio Login Pack', extensions: ['mineradio-login', 'json'] }],
    });
    if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { ok: false, cancelled: true };
    const raw = fs.readFileSync(picked.filePaths[0], 'utf8');
    const envelope = JSON.parse(raw);
    const applied = applyLoginPack({
      envelope,
      password,
      loginCookieExportMeta,
      secretStore,
    });
    if (!applied.ok) return applied;
    return { ok: true, providers: applied.providers, filePath: picked.filePaths[0] };
  } catch (e) {
    return { ok: false, error: e.message || 'IMPORT_LOGIN_PACK_FAILED', message: e.message || '导入失败' };
  }
});

ipcMain.handle('mineradio-login-pack-qr-start', async (event, payload = {}) => {
  // 该通道会把五平台 cookie/token 打成 envelope 并开一个局域网服务，
  // 必须和 export-login-cookie / qr-import 一样只接受受信任的主窗口调用。
  if (!isTrustedMainWindowIpc(event)) {
    return { ok: false, error: 'UNTRUSTED_SENDER', message: '不受信任的调用来源' };
  }
  try {
    const password = String(payload.password || '');
    const providers = Array.isArray(payload.providers) ? payload.providers : [];
    const built = buildLoginPack({
      providers,
      password,
      loginCookieExportMeta,
      secretStore,
    });
    if (!built.ok) return built;
    return await startLoginPackQrSession({
      envelope: built.envelope,
      ttlMs: payload.ttlMs,
    });
  } catch (e) {
    return { ok: false, error: e.message || 'LOGIN_PACK_QR_START_FAILED', message: e.message || '二维码同步启动失败' };
  }
});

ipcMain.handle('mineradio-login-pack-qr-stop', async () => {
  try {
    return stopLoginPackQrSession();
  } catch (e) {
    return { ok: false, error: e.message || 'LOGIN_PACK_QR_STOP_FAILED' };
  }
});

ipcMain.handle('mineradio-login-pack-qr-import', async (event, payload = {}) => {
  // sender 校验：该 handler 会让主进程对任意 http(s) URL 发 GET（SSRF 面），
  // 只允许受信任主窗口调用。URL 的 host 级过滤属第二批 SSRF 收敛，见代码审查报告 #8。
  if (!isTrustedMainWindowIpc(event)) return { ok: false, error: 'UNTRUSTED_SENDER', message: '不受信任的调用来源' };
  try {
    const password = String(payload.password || '');
    const url = String(payload.url || '');
    const fetched = await fetchLoginPackEnvelopeFromUrl(url);
    if (!fetched.ok) return fetched;
    const applied = applyLoginPack({
      envelope: fetched.envelope,
      password,
      loginCookieExportMeta,
      secretStore,
    });
    if (!applied.ok) return applied;
    return { ok: true, providers: applied.providers, url };
  } catch (e) {
    return { ok: false, error: e.message || 'LOGIN_PACK_QR_IMPORT_FAILED', message: e.message || '二维码导入失败' };
  }
});

ipcMain.handle('mineradio-liquidglass-plugins-list', async () => {
  try {
    ensureUserPluginDir();
    return { ok: true, plugins: readLiquidGlassPluginScripts() };
  } catch (e) {
    return { ok: false, error: e.message || 'LIQUIDGLASS_PLUGIN_LIST_FAILED', plugins: [] };
  }
});

/* ===== FX 自动保存 ===== */
ipcMain.on('mineradio-current-fx-autosave-read-sync', (event) => {
  if (!isTrustedMainWindowIpc(event)) return;
  const payload = readCurrentFxAutosaveFile();
  if (payload && event && event.sender && !event.sender.isDestroyed()) {
    event.sender.send('mineradio-current-fx-autosave-loaded', payload);
  }
});

ipcMain.on('mineradio-current-fx-autosave-save-sync', (event, payload) => {
  if (!isTrustedMainWindowIpc(event)) return;
  writeCurrentFxAutosaveFile(payload);
});

ipcMain.handle('mineradio-current-fx-autosave-save', async (_event, payload = {}) => {
  return writeCurrentFxAutosaveFile(payload);
});

app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
// 缓存目录可配置：默认根目录 = userData/cache (不改变现有行为，仅提供配置能力)
cacheSettings = ensureCacheDirectories(readCacheSettings());
/* 设置快照的落点交给 server：它返回 index.html 时把快照注入页面，由 head 内联脚本
 * 写回 localStorage（跨 profile 复制 leveldb 实测无效，只能走渲染进程的 API）。 */
try { process.env.MINERADIO_SETTINGS_SNAPSHOT_FILE = cacheSettingsSnapshotPath(); } catch (_) {}
/* 紧接着把上次改目录时存下的 profile Local State 放进新 profile：safeStorage 的
 * OS 加密密钥在这里，不写回去的话旧 cookie 全部解不开（表现为「登录全没了」）。
 * 必须在 Chromium 打开新 profile 之前完成。 */
try { applyProfileLocalStateSnapshot(cacheSettings); } catch (_) {}
// 关键：_REAL_APP_DATA 已在 cacheSettingsConfigPath() 附近（setPath 之前）捕获。
// Electron 的 setPath('cache', X) 会把 app.getPath('appData') 也改成 X，导致 app.getPath('userData')
// 变成 X/Mineradio（即 chromium 缓存目录）。cookie 写到那里会被 Chromium 清理，登录状态丢失。
try { app.setPath('cache', cacheSettings.chromiumPath); } catch (_) {}
try { process.env.MINERADIO_BEAT_CACHE_DIR = cacheSettings.beatmapsPath; } catch (_) {}
try { process.env.MINERADIO_NATIVE_TEMP_DIR = cacheSettings.nativePath; } catch (_) {}

// 内置歌单库：与 cookie/登录态落在同一稳定目录（_REAL_APP_DATA/APP_NAME），
// 不用 app.getPath('userData')——setPath('cache') 之后它已被篡改成 chromium 缓存目录。
/* 探针隔离：--user-data-dir 改不了 appData（_REAL_APP_DATA 在 setPath 之前就取定了），
 * 所以任何自动化测试都会往真实曲库写条目（2026-12-02：探针把 sample-3s 写进了用户曲库，
 * 用户点「导入本地音乐」时曲库非空 → 直接播了测试曲）。要隔离只能显式给根目录。 */
const LOCAL_LIBRARY_ROOT = String(process.env.MINERADIO_LOCAL_LIBRARY_DIR || '').trim() || path.join(_REAL_APP_DATA, APP_NAME);
const builtInPlaylistLibrary = new BuiltInPlaylistLibrary({ userDataPath: LOCAL_LIBRARY_ROOT });
// 本地音乐库：用户主动导入的音频文件索引 + 封面/歌词，经 mineradio-local:// 协议播放
const localMusicLibrary = new LocalMusicLibrary({ userDataPath: LOCAL_LIBRARY_ROOT });
// 导入能力票据：authorize 签发一次性 token，import 凭 token 消费（3 分钟过期，最多 8 张）
const localMusicImportCapabilities = new Map();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  writeStartupState('module-loaded', { runtimeName: APP_NAME });

  // 初始化 Login Easter Egg Gate
  const userDataPath = app.getPath('userData');
  loginEasterEggGate = new LoginEasterEggGate({
    userDataPath,
    credentialRoots: () => [
      (() => { try { return app.getPath('sessionData'); } catch (_) { return ''; } })(),
      userDataPath,
      path.join(__dirname, '..'),
    ],
  });

  // Wallpaper Engine / Full Desktop：首次相关 IPC 时再 ensure 构造
  app.on('second-instance', () => {
    if (focusMainWindow()) return;
    // 冷启动期主流程正在创建窗口：等它完成再聚焦，绝不并发再建一个。
    if (mainWindowCreationPromise) {
      mainWindowCreationPromise.then(() => focusMainWindow()).catch(() => {});
      return;
    }
    app.whenReady().then(() => ensureMainWindowCreated()).then(() => focusMainWindow())
      .catch((e) => reportWindowCreationFailure('Second instance', e));
  });

  // Web 权限显式策略（安全审查 S3）：
  // 手势缩放经 MediaPipe Camera → getUserMedia（public/js/modules/10-shell/00-gesture-resize-ui.js），
  // 除此之外本应用不需要任何 web 权限。不装 handler 时行为由 Electron 默认值决定
  // （历史默认"全部批准"），渲染进程一旦失陷即可静默开启摄像头/麦克风。
  // 策略：仅主窗口（本地 server 的 127.0.0.1/localhost origin）放行 'media'，其余一律拒绝。
  // 登录窗口（netease/qq/kugou/spotify 的 persist: 分区）只加载第三方登录页，不需要 camera。
  function isTrustedLocalRenderer(webContents) {
    try {
      return /^https?:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(String((webContents && webContents.getURL()) || ''));
    } catch (_) {
      return false;
    }
  }
  function installWebPermissionPolicy(targetSession) {
    if (!targetSession || typeof targetSession.setPermissionRequestHandler !== 'function') return;
    targetSession.setPermissionRequestHandler((webContents, permission, callback) => {
      callback(permission === 'media' && isTrustedLocalRenderer(webContents));
    });
    targetSession.setPermissionCheckHandler((webContents, permission) => (
      permission === 'media' && isTrustedLocalRenderer(webContents)
    ));
  }
  // 自定义分区（登录窗口等）的 session 创建时同样装上（session-created 一定在 app ready 之后触发）
  app.on('session-created', (_event, createdSession) => installWebPermissionPolicy(createdSession));

  app.whenReady().then(async () => {
    // Web 权限策略装上默认会话（session 使用须在 app ready 后）
    installWebPermissionPolicy(session.defaultSession);
    // mineradio-local:// 必须在任何窗口加载前就位（渲染进程可能一开机就播本地库歌曲）
    try {
      await localMusicLibrary.installProtocol(protocol);
    } catch (error) {
      console.warn('[LocalMusic] media protocol unavailable:', (error && error.message) || error);
    }
    // mineradio-wallpaper:// 同理：只注册特权 scheme 而不挂处理器，
    // 壁纸网格缩略图与视频/预览会全部加载失败（表现为「壁纸媒体不可用」）
    try {
      await ensureWallpaperEngineLibrary().installProtocol(protocol);
    } catch (error) {
      console.warn('[WallpaperEngine] media protocol unavailable:', (error && error.message) || error);
    }
    const handleDisplayLayoutChanged = () => {
      positionDesktopLyricsWindow();
      // 壁纸模式（完整桌面模式）的窗口几何由 runtime 自己跟随显示器变化重排
      if (fullDesktopModeRuntime && fullDesktopModeRuntime.isEnabled()) {
        broadcastDesktopWallpaperStatus();
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        ensureMainWindowInsideDisplay(mainWindow);
      }
      scheduleWindowStateSend(mainWindow);
    };
    screen.on('display-metrics-changed', handleDisplayLayoutChanged);
    screen.on('display-added', handleDisplayLayoutChanged);
    screen.on('display-removed', handleDisplayLayoutChanged);
    await ensureMainWindowCreated();
    /* 悬浮小组件宿主：窗口按需创建，这里只装 IPC 与存储。
     * stableUserData 必须传 setPath('cache') 之前捕获的值（见 resolveStorePath 注释）。 */
    try {
      floatingWidget.initFloatingWidget({
        getMainWindow: () => mainWindow,
        isTrustedIpc: isTrustedMainWindowIpc,
        stableUserData: _STABLE_USER_DATA,
      });
    } catch (error) {
      console.warn('[FloatingWidget] init failed:', (error && error.message) || error);
    }
    /* Folia 面板模组：只装 IPC，模组本体首次调用才 require（会起统计 Worker）。 */
    try {
      foliaPanelHost.registerFoliaPanelIpc(ipcMain);
    } catch (error) {
      console.warn('[FoliaPanel] ipc init failed:', (error && error.message) || error);
    }
  }).catch((e) => reportWindowCreationFailure('Main', e));

  // 子进程崩溃（GPU / raster / utility / audio）——renderer 的 reason=crashed 常常是它们的连锁反应，
  // 不记录就永远不知道到底是渲染进程自己炸了还是显卡/raster 进程先死。
  app.on('child-process-gone', (_event, details) => {
    const d = details || {};
    const line = `type=${d.type || '?'} reason=${d.reason || '?'} exitCode=${d.exitCode} service=${d.serviceName || '-'} name=${d.name || '-'}`;
    console.error('[ChildProcessGone]', line);
    try {
      writeStartupErrorLog('Child process gone (GPU/raster/utility/audio)', 'MR-CHILD-PROCESS-GONE', new Error(line));
    } catch (_) {}
  });

  // 本地 minidump：不联网上传，只落在 userData/Crashpad 下，用于事后定位崩溃模块。
  try {
    const { crashReporter } = require('electron');
    if (crashReporter && typeof crashReporter.start === 'function') {
      crashReporter.start({
        productName: APP_NAME,
        companyName: APP_NAME,
        submitURL: '',
        uploadToServer: false,
        compress: false,
        extra: { version: String(APP_VERSION || '') },
      });
    }
  } catch (e) {
    console.warn('[CrashReporter] start failed:', e && e.message);
  }

  app.on('activate', () => {
    if (startupCompleted && focusMainWindow()) return;
    ensureMainWindowCreated().then(() => focusMainWindow()).catch((e) => reportWindowCreationFailure('Activate', e));
  });

  /* ===== 强制全退出（2026-11-11） =====
   * 实测残留：用户点关闭按钮后托盘和任务栏都没有窗口了，7 个 Mineradio.exe
   * （主 + crashpad + gpu + 3×utility + renderer）仍挂了近 1.5 小时。
   * 三条会把退出卡住的老路径：
   *   ① closeBehavior==='tray' 时 mainWindow.on('close') 会 preventDefault + hide()；
   *   ② 其它 BrowserWindow（登录窗 / 桌面歌词 / 壁纸层）还活着，
   *      window-all-closed 永远不触发；
   *   ③ before-quit 里壁纸 runtime.dispose() 若挂起，退出被永久 preventDefault。
   * 修法：关闭按钮不再等「窗口自然关完」，而是显式销毁所有窗口 + 起超时兜底，
   * 让 Electron 主进程连同 GPU / renderer / utility / crashpad 子进程一起结束。
   */
  function killAppChildProcesses() {
    try { stopDesktopLyricsMousePoller(); } catch (_) {}
    try { stopDesktopLyricsCursorWatcher(); } catch (_) {}
  }

  function destroyAllAppWindows() {
    let all = [];
    try { all = BrowserWindow.getAllWindows() || []; } catch (_) {}
    for (const win of all) {
      try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) {}
    }
  }

  function forceExitApp(reason) {
    if (forceQuitting) return;
    forceQuitting = true;
    appQuitting = true;
    try { runAppShutdownCleanup(); } catch (_) {}
    try { killAppChildProcesses(); } catch (_) {}
    try { destroyAllAppWindows(); } catch (_) {}
    try { app.quit(); } catch (_) { try { app.exit(0); } catch (_) {} }
    /* app.quit() 仍可能被 before-quit 的 preventDefault 或未决 Promise 顶住。
       3 秒后无条件 app.exit(0)：不触发 before-quit，绕过一切拦截。 */
    if (!forceExitTimer) {
      forceExitTimer = setTimeout(() => {
        try { app.exit(0); } catch (_) { try { process.exit(0); } catch (_) {} }
      }, 3000);
      if (typeof forceExitTimer.unref === 'function') forceExitTimer.unref();
    }
  }

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') forceExitApp('window-all-closed');
  });

  function runAppShutdownCleanup() {
    if (memoryAutoTimer) clearInterval(memoryAutoTimer);
    // 二维码同步服务监听局域网且持有登录包凭据，退出时必须主动关掉。
    try { stopLoginPackQrSession(); } catch (_) {}
    clearWallpaperEngineCaptureGrant();
    if (wallpaperEngineLibrary && typeof wallpaperEngineLibrary.dispose === 'function') {
      try { wallpaperEngineLibrary.dispose(); } catch (_) {}
    }
    unregisterMineradioGlobalHotkeys();
    closeOverlayWindows();
    try { floatingWidget.disposeFloatingWidget(); } catch (_) {}
    // 面板模组可能起了统计 Worker：先 onDispose 再退出，别留孤儿线程。
    try { foliaPanelHost.disposeAll(); } catch (_) {}
    destroyTray();
    if (localServer && localServer.close) localServer.close();
    // powershell 鼠标轮询 / 光标监视是独立 OS 进程，主进程退出不一定带走。
    try { killAppChildProcesses(); } catch (_) {}
  }

  app.on('before-quit', (event) => {
    appQuitting = true;
    try { flushDesktopLyricsAnchor(); } catch (_) {}
    try { killAppChildProcesses(); } catch (_) {}
    /* 旧的 WorkerW 附着运行时现在不会再被启用（壁纸模式已改成独立效果层窗口），
     * 这段 dispose 只剩「万一旧存档/外部入口把它打开过」的兜底；
     * 常规退出由 runAppShutdownCleanup → closeOverlayWindows 销毁效果层窗口。 */
    if (!forceQuitting && fullDesktopModeRuntime && fullDesktopModeRuntime.isEnabled() && !fullDesktopQuitDisposePending) {
      event.preventDefault();
      fullDesktopQuitDisposePending = true;
      Promise.resolve(fullDesktopModeRuntime.dispose('app-before-quit'))
        .catch(() => {})
        .then(() => {
          runAppShutdownCleanup();
          app.quit();
        });
      return;
    }
    runAppShutdownCleanup();
  });

  ipcMain.handle('mineradio-get-ui-zoom', () => ({ factor: loadUiZoom() }));
ipcMain.handle('mineradio-set-ui-zoom', (event, factor) => {
  uiZoomFactor = normalizeUiZoom(factor);
  uiZoomLoaded = true;
  saveUiZoom();
  const win = getSenderWindow(event) || mainWindow;
  if (win === mainWindow) applyMainWindowZoom(win);
  return { factor: uiZoomFactor };
});

app.on('will-quit', () => {
    try { flushDesktopLyricsAnchor(); } catch (_) {}
    try { killAppChildProcesses(); } catch (_) {}
    if (forceExitTimer) { clearTimeout(forceExitTimer); forceExitTimer = null; }
    /* 防休眠的 blocker 必须在这里放掉：它是进程级状态，留着会让整个系统
     * 在播放器退出后仍然不熄屏。合并进既有 will-quit，不另开一个同事件处理器。 */
    if (playbackPowerBlockerId !== null && powerSaveBlocker.isStarted(playbackPowerBlockerId)) {
      try { powerSaveBlocker.stop(playbackPowerBlockerId); } catch (_) { }
      playbackPowerBlockerId = null;
    }
  });
}
