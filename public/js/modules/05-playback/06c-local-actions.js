var audioOutputDevices = [];
var audioInputDevices = [];
function openGsapModal(mask) {
  if (!mask) return;
  var panel = mask.querySelector('.modal');
  mask.classList.add('show');
  if (window.gsap) {
    window.gsap.killTweensOf(mask);
    if (panel) window.gsap.killTweensOf(panel);
    window.gsap.set(mask, { display: 'flex', visibility: 'visible' });
    window.gsap.fromTo(mask, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.38, ease: 'power2.out', overwrite: true });
  } else {
    mask.style.display = 'flex';
    mask.style.visibility = 'visible';
    mask.style.opacity = '1';
  }
  if (panel) {
    if (window.gsap) {
      window.gsap.fromTo(panel, { autoAlpha: 0, y: 26, scale: 0.965 }, { autoAlpha: 1, y: 0, scale: 1, duration: 0.5, ease: 'expo.out', overwrite: true });
    }
  }
}
function closeGsapModal(mask, afterClose) {
  if (!mask || !mask.classList.contains('show')) {
    if (afterClose) afterClose();
    return;
  }
  var panel = mask.querySelector('.modal');
  function finish() {
    mask.classList.remove('show');
    if (window.gsap) {
      window.gsap.set(mask, { clearProps: 'display,visibility,opacity' });
      if (panel) window.gsap.set(panel, { clearProps: 'opacity,visibility,transform,filter' });
    } else {
      mask.style.display = '';
      mask.style.visibility = '';
      mask.style.opacity = '';
    }
    if (afterClose) afterClose();
  }
  if (window.gsap) {
    window.gsap.killTweensOf(mask);
    if (panel) window.gsap.killTweensOf(panel);
    window.gsap.to(mask, { autoAlpha: 0, duration: 0.28, ease: 'power2.inOut', overwrite: true, onComplete: finish });
  } else {
    finish();
  }
}
function initIdleGuideCanvas() {}
function formatProgramTime(seconds) {
  seconds = Math.max(0, Number(seconds) || 0);
  var mins = Math.floor(seconds / 60);
  var secs = Math.floor(seconds % 60);
  return mins + ':' + String(secs).padStart(2, '0');
}
async function refreshAudioOutputDevices(showNotice) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    audioOutputDevices = [];
    if (showNotice) showToast('当前环境不支持输出接口选择');
    return;
  }
  try {
    var devices = await navigator.mediaDevices.enumerateDevices();
    audioOutputDevices = devices.filter(function(d) { return d && d.kind === 'audiooutput' && d.deviceId !== 'default'; });
    audioInputDevices = devices.filter(function(d) { return d && d.kind === 'audioinput' && d.deviceId !== 'default'; });
    renderAudioOutputDeviceUi();
    if (showNotice) showToast('输出接口已刷新');
  } catch (e) {
    audioOutputDevices = [];
    if (showNotice) showToast('输出接口读取失败');
  }
}
function renderAudioOutputDeviceUi() {
  var list = document.getElementById('audio-output-list');
  if (!list) return;
  if (!audioOutputDevices.length) {
    list.innerHTML = '<div class="audio-output-item muted">未检测到输出设备</div>';
    return;
  }
  list.innerHTML = audioOutputDevices.map(function(d) {
    return '<div class="audio-output-item" title="' + escAttr(d.label || d.deviceId) + '">' +
      '<span>' + escHtml(d.label || '未知设备') + '</span>' +
      '<small>' + escHtml(d.groupId ? '已连接' : '') + '</small></div>';
  }).join('');
}
function openAudioOutputWorkflowPanel() {
  refreshAudioOutputDevices(false);
  showToast('输出接口面板：当前 ' + (audioOutputDevices.length || 0) + ' 个设备可用');
}
function openCustomLyricModal() {
  var song = currentLyricSong();
  if (!song) {
    showToast('先播放或选择一首歌');
    return;
  }
  if (immersiveMode) setImmersiveMode(false);
  var entry = getCustomLyricEntry(song);
  var title = document.getElementById('custom-lyric-title');
  var sub = document.getElementById('custom-lyric-sub');
  var input = document.getElementById('custom-lyric-input');
  if (title) title.textContent = song.name || '当前歌曲';
  if (sub) sub.textContent = (song.artist || '') + (entry ? ' · 已保存自定义歌词' : ' · 可粘贴 LRC 或逐行输入');
  if (input) input.value = entry ? (entry.text || '') : '';
  setCustomLyricStatus(entry ? '已读取本地自定义歌词' : '提示：带 [00:12.00] 时间轴会更精准；纯文本会自动铺开', entry ? 'good' : '');
  openGsapModal(document.getElementById('custom-lyric-modal'));
  setTimeout(function(){ if (input) input.focus(); }, 120);
}
function closeCustomLyricModal() {
  closeGsapModal(document.getElementById('custom-lyric-modal'));
}
function saveCustomLyricForCurrent() {
  var song = currentLyricSong();
  var key = songCustomLyricKey(song);
  var input = document.getElementById('custom-lyric-input');
  var text = input ? String(input.value || '').trim() : '';
  if (!song || !key) {
    setCustomLyricStatus('请先播放或选择一首歌', 'fail');
    showToast('先播放或选择一首歌');
    return;
  }
  if (!text) {
    setCustomLyricStatus('请输入歌词内容', 'fail');
    return;
  }
  var lines = parseCustomLyricText(text);
  if (!lines.length) {
    setCustomLyricStatus('没有识别到可显示的歌词行', 'fail');
    return;
  }
  customLyricMap[key] = { text: text, updatedAt: Date.now() };
  customLyricPrefs[key] = 'custom';
  var saved = saveCustomLyricMap();
  saveCustomLyricPrefs();
  applyCustomLyricState(song, true);
  setCustomLyricStatus(saved ? ('已保存 ' + lines.length + ' 行，并切换为自定义歌词') : '已应用，但本地存储空间不足', saved ? 'good' : 'fail');
  showToast(saved ? '自定义歌词已保存' : '自定义歌词已应用');
  setTimeout(function(){ closeCustomLyricModal(); }, 520);
}
function deleteCustomLyricForCurrent() {
  var song = currentLyricSong();
  var key = songCustomLyricKey(song);
  if (!song || !key) {
    setCustomLyricStatus('请先播放或选择一首歌', 'fail');
    showToast('先播放或选择一首歌');
    return;
  }
  if (!customLyricMap[key]) {
    setCustomLyricStatus('当前歌曲没有自定义歌词', 'fail');
    return;
  }
  delete customLyricMap[key];
  delete customLyricPrefs[key];
  saveCustomLyricMap();
  saveCustomLyricPrefs();
  applyOriginalLyricsState();
  var input = document.getElementById('custom-lyric-input');
  if (input) input.value = '';
  setCustomLyricStatus('已删除，恢复原歌词', 'good');
  showToast('已恢复原歌词');
}

function cloneSong(song) {
  return hydrateCustomCover(Object.assign({}, song));
}

function songLikeKey(song) {
  if (!song) return '';
  if (typeof queueItemKey === 'function') {
    try { return String(queueItemKey(song) || ''); } catch (_) {}
  }
  return String(song.localKey || song.localFileId || song.id || song.name || '');
}

function isSongLiked(song) {
  var key = songLikeKey(song);
  return !!(key && likedSongMap[key]);
}

function heartIconSvg() {
  return '<svg class="heart-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.45c-.32 0-.62-.12-.86-.34l-1.23-1.12C5.54 16.03 2.25 13.05 2.25 8.9 2.25 5.48 4.88 2.9 8.28 2.9c1.7 0 3.35.72 4.52 1.96C13.97 3.62 15.62 2.9 17.32 2.9c3.4 0 6.03 2.58 6.03 6 0 4.15-3.29 7.13-7.66 11.09l-1.23 1.12c-.24.22-.54.34-.86.34z"/></svg>';
}
function playlistPlusIconSvg() {
  return '<svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h10"/><path d="M4 11h10"/><path d="M4 16h7"/><path d="M18 14v6"/><path d="M15 17h6"/></svg>';
}
function artistCollectTrayIconSvg() {
  return '<svg fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v9"/><path d="M7.5 9.5h9"/><path d="M4.5 12.5v6h15v-6"/></svg>';
}
function artistNextPlusIconSvg() {
  return '<svg fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.5v13"/><path d="M5.5 12h13"/></svg>';
}

function updateLikeButtons(song) {
  song = song || (typeof currentCoverSong === 'function' ? currentCoverSong() : null);
  var liked = isSongLiked(song);
  var btn = document.getElementById('heart-btn');
  if (btn) {
    btn.classList.toggle('liked', liked);
    btn.classList.remove('busy');
    btn.title = liked ? '取消红心' : '红心喜欢';
  }
  var collectBtn = document.getElementById('collect-btn');
  if (collectBtn) collectBtn.classList.toggle('busy', collectBusy);
}

function syncLikeStatusForSongs(songs) {
  if (!songs || !songs.length) return;
  if (typeof refreshSearchResultActionStates === 'function') refreshSearchResultActionStates();
  updateLikeButtons();
}
function syncLikeStatusForSong(song) {
  updateLikeButtons(song);
}
function markSongsLiked(songs, liked) {
  (songs || []).forEach(function (song) {
    var key = songLikeKey(song);
    if (key) likedSongMap[key] = !!liked;
  });
}
function refreshSearchResultActionStates() {
  if (typeof playlist === 'undefined' || !playlist || !$results || !$results.children.length) return;
  Array.prototype.forEach.call($results.querySelectorAll('[data-like-index]'), function (btn) {
    var i = Number(btn.getAttribute('data-like-index'));
    var song = playlist[i];
    var liked = isSongLiked(song);
    btn.classList.toggle('liked', liked);
    btn.title = liked ? '取消红心' : '红心喜欢';
  });
}

function toggleLikeSong(song, opts) {
  if (!song) return;
  var key = songLikeKey(song);
  if (!key) { showToast('这首歌缺少本地标识，无法收藏'); return; }
  var next = !isSongLiked(song);
  likedSongMap[key] = next;
  if (opts && opts.anchor && typeof heartFxFeedback === 'function') heartFxFeedback(opts.anchor, next);
  if (opts && opts.anchor && next && typeof heartScenePlay === 'function') heartScenePlay();
  if (typeof safeRenderQueuePanel === 'function') safeRenderQueuePanel('like-toggle', { scrollCurrent: typeof miniQueueOpen !== 'undefined' && miniQueueOpen });
  refreshSearchResultActionStates();
  updateLikeButtons(song);
  showToast(next ? '已加入红心喜欢' : '已取消红心');
}
function toggleLikeCurrent() { toggleLikeSong(typeof currentCoverSong === 'function' ? currentCoverSong() : null, { anchor: document.getElementById('heart-btn') }); }
function toggleLikeSearchResult(i) { if (typeof playlist !== 'undefined' && playlist[i]) toggleLikeSong(playlist[i]); }
function toggleLikeQueueIndex(i) { if (typeof playQueue !== 'undefined' && playQueue[i]) toggleLikeSong(playQueue[i]); }
function toggleLikeDetailSong(song) { toggleLikeSong(song); }

function openCollectModal(song) {
  if (!song) { showToast('先播放或选择一首歌'); return; }
  collectTargetSong = song;
  renderCollectModal();
  openGsapModal(document.getElementById('collect-modal'));
  if (typeof refreshUserPlaylists === 'function') {
    refreshUserPlaylists(false).then(function () { renderCollectModal(); }).catch(function () { renderCollectModal(); });
  }
}
function openCollectModalForCurrent() { openCollectModal(typeof currentCoverSong === 'function' ? currentCoverSong() : null); }
function collectSearchResult(i) { if (typeof playlist !== 'undefined' && playlist[i]) openCollectModal(playlist[i]); }
function collectQueueIndex(i) { if (typeof playQueue !== 'undefined' && playQueue[i]) openCollectModal(playQueue[i]); }
function collectDetailSong(song) { openCollectModal(song); }
function closeCollectModal() {
  closeGsapModal(document.getElementById('collect-modal'), function () {
    collectTargetSong = null;
    var input = document.getElementById('collect-new-name');
    if (input) input.value = '';
  });
}
function collectPlaylistCover(pl, size) {
  var cover = pl && pl.cover ? String(pl.cover) : '';
  return cover ? imgTagFromSrc(cover) : '<div class="cover-placeholder built-in">MR</div>';
}
function renderCollectModal() {
  var current = document.getElementById('collect-current');
  var list = document.getElementById('collect-list');
  if (!current || !list) return;
  var song = collectTargetSong || {};
  var cover = songCoverSrc(song, 80);
  current.innerHTML = (cover ? imgTagFromSrc(cover) : '<div class="cover-placeholder"></div>') +
    '<div style="min-width:0"><div class="collect-title">' + escHtml(song.name || '当前歌曲') + '</div><div class="collect-sub">' + escHtml(song.artist || '') + '</div></div>';
  var builtInRows = (builtInPlaylists || []).map(function (pl) {
    return '<div class="collect-item" data-collect-key="builtin:' + escHtml(String(pl.id || '')) + '" data-built-in-pid="' + escHtml(String(pl.id || '')) + '" onclick="addCollectTargetToBuiltInPlaylist(this.getAttribute(\'data-built-in-pid\'))">' +
      collectPlaylistCover(pl, 80) +
      '<div style="min-width:0"><div class="collect-title">' + escHtml(pl.name || '') + '</div><div class="collect-sub">' + (pl.trackCount || 0) + ' 首 · 保存在本机</div></div>' +
      '</div>';
  }).join('');
  var localRows = (typeof listLocalPlaylists === 'function' ? listLocalPlaylists() : []).map(function (pl) {
    return '<div class="collect-item" data-collect-key="local:' + escHtml(String(pl.id || '')) + '" data-local-pid="' + escHtml(String(pl.id || '')) + '" onclick="addCollectTargetToLocalPlaylist(this.getAttribute(\'data-local-pid\'))">' +
      '<div class="cover-placeholder built-in">LC</div>' +
      '<div style="min-width:0"><div class="collect-title">' + escHtml(pl.name || '') + '</div><div class="collect-sub">' + (pl.songs ? pl.songs.length : 0) + ' 首 · 本地歌单</div></div>' +
      '</div>';
  }).join('');
  list.innerHTML = '<div class="collect-section-title"><span>歌单</span><small>全部保存在本机</small></div>' +
    (builtInRows || '') + (localRows || '') +
    ((builtInRows || localRows) ? '' : '<div class="collect-empty compact">还没有歌单，在上方输入名称即可创建</div>');
  if (window.gsap) animateListItems(list, '.collect-item', { x: 0, y: 6, stagger: 0.012, duration: 0.18, limit: 18 });
}
function setCollectBusyPid(pid, busy, kind) {
  var list = document.getElementById('collect-list');
  if (!list) return;
  Array.prototype.forEach.call(list.querySelectorAll('.collect-item'), function (item) {
    var key = (kind || 'builtin') + ':' + String(pid || '');
    item.classList.toggle('busy', !!busy && item.getAttribute('data-collect-key') === key);
  });
}
async function createPlaylistFromCollect() {
  var input = document.getElementById('collect-new-name');
  var name = input ? String(input.value || '').trim() : '';
  if (!name) { showToast('先输入歌单名称'); return; }
  if (collectBusy || !collectTargetSong) return;
  collectBusy = true;
  try {
    var created = await createBuiltInPlaylist(name, collectTargetSong);
    if (created && created.ok !== false) {
      if (input) input.value = '';
      showToast('已创建歌单并收藏');
      if (typeof refreshUserPlaylists === 'function') await refreshUserPlaylists(true);
      renderCollectModal();
    } else {
      showToast((created && (created.error || created.message)) || '创建歌单失败');
    }
  } catch (e) {
    showToast('创建歌单失败');
  } finally {
    collectBusy = false;
  }
}
async function addCollectTargetToBuiltInPlaylist(pid) {
  if (collectBusy || !collectTargetSong || !pid) return;
  if (typeof addTrackToBuiltInPlaylist !== 'function') { showToast('当前环境无法写入歌单'); return; }
  collectBusy = true;
  setCollectBusyPid(pid, true, 'builtin');
  try {
    var added = await addTrackToBuiltInPlaylist(pid, collectTargetSong);
    showToast(added ? '已收藏到歌单' : '这首歌已经在歌单里了');
    if (added) closeCollectModal();
  } catch (e) {
    showToast('收藏失败');
  } finally {
    collectBusy = false;
    setCollectBusyPid(pid, false, 'builtin');
  }
}
function addCollectTargetToLocalPlaylist(pid) {
  if (collectBusy || !collectTargetSong || !pid) return;
  var pl = typeof getLocalPlaylistById === 'function' ? getLocalPlaylistById(pid) : null;
  if (!pl) { showToast('本地歌单不存在'); return; }
  var exists = (pl.songs || []).some(function (s) { return songLikeKey(s) === songLikeKey(collectTargetSong); });
  if (exists) { showToast('这首歌已经在歌单里了'); return; }
  var next = (pl.songs || []).concat([cloneSong(collectTargetSong)]);
  if (typeof updateLocalPlaylistSongs === 'function') updateLocalPlaylistSongs(pid, next);
  else {
    var all = typeof readLocalPlaylists === 'function' ? readLocalPlaylists() : [];
    var hit = all.find(function (p) { return p.id === String(pid); });
    if (hit) { hit.songs = next; if (typeof writeLocalPlaylists === 'function') writeLocalPlaylists(all); }
  }
  showToast('已收藏到本地歌单');
  closeCollectModal();
}

// 兼容层：本地版只播放本地音乐，保留同名函数让旧界面逻辑安全通过。
function hasAnyPlatformLogin() { return true; }
function hasPlatformLogin() { return true; }
function platformMeta(provider) {
  return { key: 'local', short: 'LOCAL', label: '本地曲库', app: '本地曲库', dot: 'local' };
}
function platformStatus(provider) { return loginStatus; }
function loginProviderVipText() { return ''; }
function renderUserBtn() {}
function onUserBtnClick() { showToast('本地版只播放本地音乐'); }
function showLoginModal() { showToast('本地版只播放本地音乐'); }
function closeLoginModal() {}
function showUserModal() {}
function closeUserModal() {}
function openProviderLogin() { showToast('本地版只播放本地音乐'); }
function openLoginModal() {}
function doLogout() {}
function logoutLoginProvider() { return Promise.resolve({ ok: true }); }
function closeUpdatePanel() {}
// 应用内更新已移除：入口保留，点了只说明当前状态，不发起任何网络请求。
function openUpdatePanel() {
  showToast('由于不可抗力因素，本项目已无限期暂停更新，当前版本就是最后一个版本');
}
function checkForUpdates() { openUpdatePanel(); }
function bindModalBackdropClose() {
  [
    ['track-detail-modal', closeTrackDetailModal],
    ['custom-lyric-modal', closeCustomLyricModal],
    ['collect-modal', closeCollectModal],
  ].forEach(function (pair) {
    var mask = document.getElementById(pair[0]);
    if (!mask || mask.__backdropCloseBound) return;
    mask.__backdropCloseBound = true;
    mask.addEventListener('click', function (e) {
      if (e.target === mask) pair[1]();
    });
  });
}

// 播放兜底兼容层：本地版没有在线换源，保留同名入口避免旧调用点报错。
function showSourceFallbackNotice(title, body) {
  showToast(String(title || '') + (body ? ' · ' + body : ''));
}
function tryAutoPlaybackFallback() { return Promise.resolve(null); }
function completeSourceFallbackRecovery() {}
function sourceFallbackRecoveryFromOptions() { return null; }
function sourceFallbackRecoveryCanContinue() { return false; }
function settleExpiredSourceFallbackPlayback() { return false; }
function skipFailedQueueItem() {}
function handlePlaybackUnavailable(song) {
  showToast('这首歌暂时无法播放，请换一首本地音乐');
}
function retryQQPlaybackWithCompatibleQuality() { return Promise.resolve(false); }
function retrySameSourcePlayback() { return Promise.resolve(null); }
function ensureQQSessionBeforePlay() { return Promise.resolve(); }

