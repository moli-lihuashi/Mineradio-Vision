// =============================================================================
// 首页动作（本地曲库版）：搜索 / 导入 / 曲库 / 空白关闭
// =============================================================================

function runHomeSearch(query, mode) {
  prepareLeaveHomeForPlayback();
  updateEmptyHomeVisibility();
  setSearchMode('local');
  var q = String(query || '').trim();
  var area = document.getElementById('search-area');
  if (area) setPeek(area, true, 'search');
  if ($input) {
    $input.value = q;
    $input.focus();
  }
  if (q) doSearch(q);
  else renderSearchHistory();
}
function skipLoginAndFocusSearch() {
  setTimeout(function(){ runHomeSearch(''); }, 180);
}
function openHomeLocalImport() {
  prepareLeaveHomeForPlayback();
  updateEmptyHomeVisibility();
  // 曲库非空直接排队播放（重启后不用重新选文件）；空库才开文件选择器
  if (typeof loadPersistedLocalLibraryIntoQueue === 'function' && loadPersistedLocalLibraryIntoQueue()) return;
  var input = document.getElementById('file-input');
  if (input) input.click();
}
function openHomeProductGuide() {
  setTimeout(function(){ startVisualGuide({ manual: true, source: 'home' }); }, 160);
}
function openHomePlaylist(index) {
  openHomeLibrary();
}
function openHomePodcast(index) {
  openHomeLocalImport();
}
function openHomeThirdCard() {
  openHomeLocalImport();
}
function openHomeLibrary() {
  homeSuppressed = false;
  if (typeof setHomeControlsLocked === 'function') setHomeControlsLocked(false);
  openPlaylistPanelTab('playlists', true);
  refreshUserPlaylists(true);
}
function openLocalLibrary() {
  openHomeLibrary();
}
function playHomeRecent() {
  if (typeof importLocalAudioSongs !== 'function') { openHomeLocalImport(); return; }
  var session = typeof readPlaybackSession === 'function' ? readPlaybackSession() : null;
  var song = session && session.song;
  var tracks = Array.isArray(persistentLocalLibraryTracks) ? persistentLocalLibraryTracks : [];
  if (song) {
    var idx = tracks.findIndex(function (t) { return String(t.localKey || '') === String(song.localKey || ''); });
    if (idx >= 0) {
      importLocalAudioSongs(tracks.slice(idx).concat(tracks.slice(0, idx)).map(cloneSong), { mode: 'persistent-library' });
      return;
    }
  }
  if (tracks.length) {
    importLocalAudioSongs(tracks.map(cloneSong), { mode: 'persistent-library' });
    return;
  }
  openHomeLocalImport();
}
function playRandomLocalLibrary() {
  var tracks = Array.isArray(persistentLocalLibraryTracks) ? persistentLocalLibraryTracks : [];
  if (!tracks.length) { openHomeLocalImport(); return; }
  var start = Math.floor(Math.random() * tracks.length);
  importLocalAudioSongs(tracks.slice(start).concat(tracks.slice(0, start)).map(cloneSong), { mode: 'persistent-library' });
}
function homeLocalCover(song) {
  if (!song) return '';
  try {
    var src = songCoverSrc(song, 200);
    return src ? '<img src="' + escAttr(src) + '" alt="" loading="lazy" onerror="mineradioCoverFallback(this)">' : '';
  } catch (_) { return ''; }
}
function syncContinueCard() {
  var sub = document.getElementById('home-recent-sub');
  if (!sub) return;
  var session = typeof readPlaybackSession === 'function' ? readPlaybackSession() : null;
  var song = session && session.song;
  sub.textContent = song && song.name ? ('上次听到：' + song.name) : '从上次停下的地方继续';
}
function refreshContinueCardLive() {}
function renderHomeDiscover() {
  var tracks = Array.isArray(persistentLocalLibraryTracks) ? persistentLocalLibraryTracks : [];
  var count = document.getElementById('home-local-count');
  if (count) count.textContent = tracks.length ? (tracks.length + ' 首本地音乐') : '还没有导入音乐';
  var localArt = document.getElementById('home-local-art');
  if (localArt) localArt.innerHTML = homeLocalCover(tracks[0]);
  var recentArt = document.getElementById('home-recent-art');
  if (recentArt) {
    var session = typeof readPlaybackSession === 'function' ? readPlaybackSession() : null;
    recentArt.innerHTML = homeLocalCover(session && session.song);
  }
  var shuffleArt = document.getElementById('home-shuffle-art');
  if (shuffleArt) shuffleArt.innerHTML = homeLocalCover(tracks[Math.floor(Math.random() * Math.max(1, tracks.length))]);
  syncContinueCard();
}
function hydrateHomeDiscoverFromCache() { return false; }
function loadHomeDiscover() { renderHomeDiscover(); return Promise.resolve(); }
function hydrateHomeWeatherFromCache() {}
function initHomeSceneRow() {
  var row = document.getElementById('home-scene-row');
  if (row) { row.innerHTML = ''; row.style.display = 'none'; }
}
function bootstrapScenePresets() {}
function waitForHomeDiscoverIdle(timeout) { return Promise.resolve(); }

// Home 切换冷却：快速反复切换 Home 会反复重排/重合成页面，把主线程压到短时
// 过载，进而让 Chromium 回收 WE 壁纸玻璃镜像的 WebGL 上下文（整屏壁纸变黑）。
var homeToggleCooldownUntil = 0;
var HOME_TOGGLE_COOLDOWN_MS = 400;
function goHome() {
  var now = performance.now();
  if (now < homeToggleCooldownUntil) {
    if (typeof homeCooldownNudge === 'function') homeCooldownNudge();
    return;
  }
  homeToggleCooldownUntil = now + HOME_TOGGLE_COOLDOWN_MS;
  if (document.body.classList.contains('sonic-topography-active')) {
    try { setPreset(0, { silent: true, skipTransition: true }); } catch (_) {}
    document.body.classList.remove('sonic-topography-active');
  }
  if (homeForcedOpen || emptyHomeActive) {
    dismissHomePage({ toast: true });
    showToast('已关闭 Home');
    return;
  }
  showHome({ forceLoad: true, forced: true, closePanels: true });
  if (typeof playHomeEnterAnimation === 'function') playHomeEnterAnimation();
  showToast('已回到 Home');
}
function dismissHomePage(opts) {
  hideHome({ suppress: true });
  setPeek(document.getElementById('search-area'), false, 'search');
  if (typeof setFocusZone === 'function') setFocusZone(null, true);
}
function isPointInsideRectWithPad(x, y, rect, pad) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  pad = Number(pad) || 0;
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}
function isPointNearHomeContent(x, y) {
  var selectors = ['.home-card', '.home-tile', '.home-chip'];
  for (var i = 0; i < selectors.length; i++) {
    var nodes = document.querySelectorAll(selectors[i]);
    for (var j = 0; j < nodes.length; j++) {
      if (isPointInsideRectWithPad(x, y, nodes[j].getBoundingClientRect(), 12)) return true;
    }
  }
  return false;
}
function isHomeBlankDismissClick(e) {
  return false;
}

// 首页首屏快照（服务端没有在线推荐，直接按本地曲库与上次播放绘制）
function paintHomeLocalSnapshot() {
  if (typeof renderHomeDiscover === 'function') renderHomeDiscover();
  if (typeof syncContinueCard === 'function') syncContinueCard();
}
// 启动引导延后：本地版没有登录步骤，直接跳过。
function scheduleStartupLoginGuide() { return false; }
