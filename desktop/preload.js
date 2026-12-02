const { contextBridge, ipcRenderer, webUtils } = require('electron');

let cachedApiToken = '';
const apiTokenReady = ipcRenderer.invoke('mineradio-get-api-token').then((token) => {
  cachedApiToken = String(token || '');
  return cachedApiToken;
}).catch(() => '');

contextBridge.exposeInMainWorld('desktopWindow', {
  isDesktop: true,
  getApiToken: () => cachedApiToken,
  fetchApiToken: () => apiTokenReady,
  minimize: () => ipcRenderer.invoke('desktop-window-minimize'),
  toggleMaximize: () => ipcRenderer.invoke('desktop-window-toggle-maximize'),
  toggleFullscreen: () => ipcRenderer.invoke('desktop-window-toggle-fullscreen'),
  exitFullscreenWindowed: () => ipcRenderer.invoke('desktop-window-exit-fullscreen-windowed'),
  getState: () => ipcRenderer.invoke('desktop-window-get-state'),
  close: (behavior) => ipcRenderer.invoke('desktop-window-close', behavior),
  getCloseBehavior: () => ipcRenderer.invoke('desktop-window-get-close-behavior'),
  setCloseBehavior: (behavior) => ipcRenderer.invoke('desktop-window-set-close-behavior', behavior),
  getCloseAction: () => ipcRenderer.invoke('desktop-window-get-close-action'),
  setCloseAction: (action) => ipcRenderer.invoke('desktop-window-set-close-action', action),
  getUiZoom: () => ipcRenderer.invoke('mineradio-get-ui-zoom'),
  setUiZoom: (factor) => ipcRenderer.invoke('mineradio-set-ui-zoom', factor),
  // 播放时阻止系统休眠：true 只在「设置开着且真的在出声」时传，暂停/结束要传 false
  setPlaybackPowerBlocker: (enabled) => ipcRenderer.invoke('mineradio-set-playback-power-blocker', !!enabled),
  openNeteaseMusicLogin: () => ipcRenderer.invoke('netease-music-open-login'),
  clearNeteaseMusicLogin: () => ipcRenderer.invoke('netease-music-clear-login'),
  openQQMusicLogin: (options) => ipcRenderer.invoke('qq-music-open-login', options || {}),
  clearQQMusicLogin: () => ipcRenderer.invoke('qq-music-clear-login'),
  openKugouMusicLogin: () => ipcRenderer.invoke('kugou-music-open-login'),
  clearKugouMusicLogin: () => ipcRenderer.invoke('kugou-music-clear-login'),
  clearQishuiMusicLogin: () => ipcRenderer.invoke('qishui-music-clear-login'),
  openSpotifyMusicLogin: () => ipcRenderer.invoke('spotify-music-open-login'),
  openSpotifyMusicLoginExternal: () => ipcRenderer.invoke('spotify-music-open-login-external'),
  clearSpotifyMusicLogin: () => ipcRenderer.invoke('spotify-music-clear-login'),
  // 打开 Petdex 宠物库（主进程硬编码目标地址，不接受前端传 URL）
  openPetdex: () => ipcRenderer.invoke('mineradio-open-petdex'),
  exportLoginCookie: (provider) => ipcRenderer.invoke('mineradio-export-login-cookie', provider),
  exportLoginSessionPack: (payload) => ipcRenderer.invoke('mineradio-export-login-pack', payload || {}),
  importLoginSessionPack: (payload) => ipcRenderer.invoke('mineradio-import-login-pack', payload || {}),
  startLoginPackQrSync: (payload) => ipcRenderer.invoke('mineradio-login-pack-qr-start', payload || {}),
  stopLoginPackQrSync: () => ipcRenderer.invoke('mineradio-login-pack-qr-stop'),
  importLoginPackFromQrUrl: (payload) => ipcRenderer.invoke('mineradio-login-pack-qr-import', payload || {}),
  listLiquidGlassPlugins: () => ipcRenderer.invoke('mineradio-liquidglass-plugins-list'),
  readLyricCache: (key) => ipcRenderer.invoke('mineradio-cache-read-lyric', key),
  writeLyricCache: (key, payload) => ipcRenderer.invoke('mineradio-cache-write-lyric', key, payload),
  openUpdateInstaller: (filePath) => ipcRenderer.invoke('mineradio-open-update-installer', filePath),
  restartApp: () => ipcRenderer.invoke('mineradio-restart-app'),
  getBuildFreshness: () => ipcRenderer.invoke('mineradio-build-freshness'),
  // 主进程早已实现 mineradio-get-gpu-diagnostics，但以前没暴露到 desktopWindow，
  // 渲染层的 typeof 守卫会静默跳过，性能报告里的 gpu 字段永远是 null。
  getGpuDiagnostics: () => ipcRenderer.invoke('mineradio-get-gpu-diagnostics'),
  configureGlobalHotkeys: (bindings) => ipcRenderer.invoke('mineradio-hotkeys-configure-global', bindings || []),
  exportJsonFile: (payload) => ipcRenderer.invoke('mineradio-export-json-file', payload || {}),
  importJsonFile: () => ipcRenderer.invoke('mineradio-import-json-file'),
  notePerfEvent: (payload) => ipcRenderer.invoke('mineradio-perf-note', payload),
  onGlobalHotkey: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('mineradio-global-hotkey', listener);
    return () => ipcRenderer.removeListener('mineradio-global-hotkey', listener);
  },
  setDesktopLyricsEnabled: (enabled, payload) => ipcRenderer.invoke('mineradio-desktop-lyrics-set-enabled', !!enabled, payload || {}),
  updateDesktopLyrics: (payload) => ipcRenderer.invoke('mineradio-desktop-lyrics-update', payload || {}),
  onDesktopLyricsLockState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('mineradio-desktop-lyrics-lock-state', listener);
    return () => ipcRenderer.removeListener('mineradio-desktop-lyrics-lock-state', listener);
  },
  onDesktopLyricsEnabledState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('mineradio-desktop-lyrics-enabled-state', listener);
    return () => ipcRenderer.removeListener('mineradio-desktop-lyrics-enabled-state', listener);
  },
  listWallpaperEngineProjects: (payload) => ipcRenderer.invoke('mineradio-wallpaper-engine-list', payload || {}),
  getWallpaperEngineProjectDetails: (id) => ipcRenderer.invoke('mineradio-wallpaper-engine-project-details', String(id || '')),
  openWallpaperEngineProjectDetails: (id, target) => ipcRenderer.invoke('mineradio-wallpaper-engine-open-project-details', {
    id: String(id || ''),
    target: target === 'workshop' ? 'workshop' : 'we',
  }),
  chooseWallpaperEngineDirectory: () => ipcRenderer.invoke('mineradio-wallpaper-engine-choose-directory'),
  chooseWallpaperEngineProjectFile: () => ipcRenderer.invoke('mineradio-wallpaper-engine-choose-project-file'),
  removeWallpaperEngineDirectory: (rootId) => ipcRenderer.invoke('mineradio-wallpaper-engine-remove-directory', String(rootId || '')),
  getWallpaperEngineRuntimeStatus: (payload) => ipcRenderer.invoke('mineradio-wallpaper-engine-runtime-status', payload || {}),
  startWallpaperEngineScene: (payload) => ipcRenderer.invoke('mineradio-wallpaper-engine-start-scene', payload || {}),
  stopWallpaperEngineScene: (payload) => ipcRenderer.invoke('mineradio-wallpaper-engine-stop-scene', payload || {}),
  onWallpaperEngineHostBoundsChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('mineradio-wallpaper-engine-host-bounds-changed', listener);
    return () => ipcRenderer.removeListener('mineradio-wallpaper-engine-host-bounds-changed', listener);
  },
  setWallpaperMode: (enabled, payload) => ipcRenderer.invoke('mineradio-wallpaper-set-enabled', !!enabled, payload || {}),
  updateWallpaperMode: (payload) => ipcRenderer.invoke('mineradio-wallpaper-update', payload || {}),
  getWallpaperModeStatus: () => ipcRenderer.invoke('mineradio-wallpaper-get-status'),
  onWallpaperModeState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('mineradio-wallpaper-runtime-state', listener);
    return () => ipcRenderer.removeListener('mineradio-wallpaper-runtime-state', listener);
  },
  /* 壁纸模式（桌面效果层窗口）专用通道。
   * 主窗口 → 效果层窗口：pushStageSession 每秒把「同一首歌同一秒」送过去；
   * 效果层窗口 → 主进程：stageReady 表示这一页已经能接状态了（页面可能错过首帧那条）。 */
  pushStageSession: (session) => ipcRenderer.invoke('mineradio-stage-session', session || null),
  stageReady: () => ipcRenderer.invoke('mineradio-stage-ready'),
  /* 效果层页面加载完成：主窗口收到后立刻补一条 full（别等 15s 定时刷新）。 */
  onStageWindowReady: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('mineradio-stage-window-ready', listener);
    return () => ipcRenderer.removeListener('mineradio-stage-window-ready', listener);
  },
  onStageState: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload || {});
    ipcRenderer.on('mineradio-stage-state', listener);
    return () => ipcRenderer.removeListener('mineradio-stage-state', listener);
  },
  /* 壁纸模式切换会销毁重建窗口，页面必重载一次。销毁前主进程喊一声，渲染端立刻
   * savePlaybackSession(true) —— 平时那套是 4.5 秒节流 + 开头 0.2 秒不存，
   * 直接重建会把最近的进度丢掉，接回来会倒退好几秒。 */
  onPlaybackSnapshotFlushRequest: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = () => callback();
    ipcRenderer.on('mineradio-playback-snapshot-flush', listener);
    return () => ipcRenderer.removeListener('mineradio-playback-snapshot-flush', listener);
  },
  // 内存管理
  getMemorySnapshot: () => ipcRenderer.invoke('mineradio-memory-get-snapshot'),
  trimAppMemory: (pids) => ipcRenderer.invoke('mineradio-memory-trim-app', pids),
  purgeSystemMemory: (options) => ipcRenderer.invoke('mineradio-memory-purge-system', options || {}),
  configureMemoryAuto: (config) => ipcRenderer.invoke('mineradio-memory-configure-auto', config || {}),
  setBackgroundThrottling: (enabled) => ipcRenderer.invoke('mineradio-set-background-throttling', !!enabled),
  // 缓存目录可配置
  getCacheSettings: () => ipcRenderer.invoke('mineradio-cache-get-settings'),
  chooseCacheDirectory: () => ipcRenderer.invoke('mineradio-cache-choose-directory'),
  setCacheSettings: (payload) => ipcRenderer.invoke('mineradio-cache-set-settings', payload || {}),
  // 改缓存目录前把 localStorage 全量交给主进程（跨 profile 复制 leveldb 无效）
  saveSettingsSnapshot: (payload) => ipcRenderer.invoke('mineradio-cache-save-settings-snapshot', payload || {}),
  // 页面已把快照写回 localStorage → 删掉一次性快照文件
  consumeSettingsSnapshot: () => ipcRenderer.invoke('mineradio-cache-consume-settings-snapshot'),
  // 阶段 3A：可选 WASAPI 共享输出（默认关；PCM 由渲染进程旁路推送）
  wasapiAvailable: () => ipcRenderer.invoke('mineradio-wasapi-available'),
  wasapiStatus: () => ipcRenderer.invoke('mineradio-wasapi-status'),
  wasapiOpen: (payload) => ipcRenderer.invoke('mineradio-wasapi-open', payload || {}),
  wasapiClose: () => ipcRenderer.invoke('mineradio-wasapi-close'),
  wasapiSetVolume: (volume) => ipcRenderer.invoke('mineradio-wasapi-set-volume', volume),
  wasapiWrite: (float32Interleaved) => {
    try { ipcRenderer.send('mineradio-wasapi-write', float32Interleaved); } catch (_) {}
  },
  // 内置歌单库（Mineradio 本机歌单，可混存五个平台的歌曲）
  listBuiltInPlaylists: () => ipcRenderer.invoke('mineradio-built-in-playlists-list'),
  readBuiltInPlaylist: (id, options) => ipcRenderer.invoke('mineradio-built-in-playlist-page', String(id || ''), options || {}),
  createBuiltInPlaylist: (name) => ipcRenderer.invoke('mineradio-built-in-playlist-create', String(name || '')),
  renameBuiltInPlaylist: (id, name) => ipcRenderer.invoke('mineradio-built-in-playlist-rename', String(id || ''), String(name || '')),
  deleteBuiltInPlaylist: (id) => ipcRenderer.invoke('mineradio-built-in-playlist-delete', String(id || '')),
  addBuiltInPlaylistTrack: (id, track) => ipcRenderer.invoke('mineradio-built-in-playlist-add-track', String(id || ''), track || {}),
  removeBuiltInPlaylistTrack: (id, index) => ipcRenderer.invoke('mineradio-built-in-playlist-remove-track', String(id || ''), Number(index)),
  reorderBuiltInPlaylistTrack: (id, fromIndex, toIndex) => ipcRenderer.invoke('mineradio-built-in-playlist-reorder-track', String(id || ''), Number(fromIndex), Number(toIndex)),
  importBuiltInPlaylists: (payload) => ipcRenderer.invoke('mineradio-built-in-playlist-import', payload),
  exportBuiltInPlaylist: (id) => ipcRenderer.invoke('mineradio-built-in-playlist-export', String(id || '')),
  // 本地音乐库（用户主动导入的音频，经 mineradio-local:// 播放）
  listLocalMusicLibrary: () => ipcRenderer.invoke('mineradio-local-library-list'),
  readLocalMusicLyric: (localFileId) => ipcRenderer.invoke('mineradio-local-library-lyric', String(localFileId || '')),
  importLocalMusicFiles: async (files) => {
    const entries = [];
    for (const file of Array.from(files || [])) {
      let filePath = '';
      try {
        filePath = webUtils && typeof webUtils.getPathForFile === 'function' ? webUtils.getPathForFile(file) : '';
      } catch (_) {}
      if (!filePath) continue;
      entries.push({
        path: filePath,
        relativePath: String((file && (file.webkitRelativePath || file.name)) || ''),
      });
    }
    if (!entries.length) return { ok: false, count: 0, tracks: [], error: 'NO_AUTHORIZED_LOCAL_AUDIO' };
    const authorization = await ipcRenderer.invoke('mineradio-local-library-authorize', { files: entries });
    if (!authorization || authorization.ok !== true || !authorization.token) return authorization;
    return ipcRenderer.invoke('mineradio-local-library-import', { token: authorization.token });
  },
  onStateChange: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('desktop-window-state', listener);
    return () => ipcRenderer.removeListener('desktop-window-state', listener);
  },
  /* ---- 悬浮小组件（Enhanced Remote Widget）----
   * 状态上行用 send（高频、不等待回执），操作下行用 on 订阅（主进程推过来）。 */
  floatingWidget: {
    status: () => ipcRenderer.invoke('mineradio-floating-widget-status'),
    toggle: (visible) => ipcRenderer.invoke('mineradio-floating-widget-toggle',
      typeof visible === 'boolean' ? { visible } : {}),
    setAlwaysOnTop: (value) => ipcRenderer.invoke('mineradio-floating-widget-set-always-on-top', !!value),
    /* 打开的偏好设置窗口（布局 / 主题 / 歌词样式 / 尺寸 / 滚轮行为） */
    openSettings: () => ipcRenderer.invoke('mineradio-floating-widget-open-settings'),
    /* 内嵌版：皮肤面板直接取快照 / 下发设置，不弹独立窗口 */
    settingsPanelOpen: () => ipcRenderer.invoke('mineradio-floating-widget-open-settings-panel'),
    applySettings: (payload) => ipcRenderer.invoke('mineradio-floating-widget-apply-settings', payload),
    onSettingsState: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('mineradio-floating-widget-settings-state', listener);
      return () => ipcRenderer.removeListener('mineradio-floating-widget-settings-state', listener);
    },
    sync: (state) => ipcRenderer.send('mineradio-floating-widget-sync', state),
    onAction: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, action) => callback(action);
      ipcRenderer.on('mineradio-floating-widget-action', listener);
      return () => ipcRenderer.removeListener('mineradio-floating-widget-action', listener);
    },
    onVisibility: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('mineradio-floating-widget-visibility', listener);
      return () => ipcRenderer.removeListener('mineradio-floating-widget-visibility', listener);
    },
  },
  /* ---- Folia 面板型模组（听歌档案）----
   * 模组的 client.mjs 走 t.rpc.call(method, ...args)，宿主把它转到这里，
   * 主进程按 id 找到 index.cjs 注册的处理函数。返回 { ok, value | error }。 */
  foliaPanel: {
    rpc: (id, method, args) => ipcRenderer.invoke('mineradio-folia-panel-rpc', {
      id: String(id || ''),
      method: String(method || ''),
      args: Array.isArray(args) ? args : []
    }),
  },
});

window.addEventListener('DOMContentLoaded', () => {
  document.documentElement.classList.add('desktop-shell-root');
  document.body.classList.add('desktop-shell');
});
