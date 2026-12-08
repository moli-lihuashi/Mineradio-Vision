// ============================================================
//  搜索（仅本地曲库）
// ============================================================
var searchTimer = null;
var searchRequestSeq = 0;
var searchLastResultQuery = '';
var searchAbort = null;
var searchPageState = null;
var searchRetryContext = null;
var SEARCH_HISTORY_STORE_KEY = 'mineradio-search-history';
var $input = document.getElementById('search-input');
var $results = document.getElementById('search-results');
var $loading = document.getElementById('loading-overlay');

function syncSearchAreaResultState() {
  var searchArea = document.getElementById('search-area');
  if (!searchArea || !$results) return;
  var hasVisibleResults = $results.classList.contains('show') && $results.children.length > 0;
  var hasIntent = !!($input && String($input.value || '').trim());
  searchArea.classList.toggle('has-results', hasVisibleResults && hasIntent);
}
if (window.MutationObserver && $results) {
  new MutationObserver(syncSearchAreaResultState).observe($results, { childList: true, attributes: true, attributeFilter: ['class'] });
}

function isMusicSearchMode(mode) {
  return true;
}
function searchResultKey(q, mode) {
  return 'local|' + String(q || '').trim();
}
function invalidatePendingMusicSearch() {
  searchRequestSeq++;
  if (searchAbort) { try { searchAbort.abort(); } catch (_) {} searchAbort = null; }
  searchPageState = null;
}
function clearSearchResults() {
  searchRequestSeq++;
  if (searchAbort) { try { searchAbort.abort(); } catch (_) {} searchAbort = null; }
  searchPageState = null;
  searchRetryContext = null;
  searchLastResultQuery = '';
  playlist = [];
  if ($results) {
    $results.innerHTML = '';
    $results.classList.remove('show');
  }
}
function searchEmptyHtml(message, opts) {
  opts = opts || {};
  if (opts.loading) {
    return '<div class="search-empty search-empty-loading" role="status">' +
      '<div class="search-empty-shimmer"></div><div class="search-empty-shimmer"></div><div class="search-empty-shimmer"></div>' +
      '<div class="search-empty-text">' + escHtml(message || '搜索中…') + '</div></div>';
  }
  var retryBtn = '';
  if (opts.retry) {
    retryBtn = '<button type="button" class="search-retry-btn" onclick="retryMusicSearch()" ' +
      'style="margin-top:10px;padding:6px 18px;border-radius:16px;border:1px solid rgba(255,255,255,0.25);background:rgba(255,255,255,0.08);color:inherit;cursor:pointer;font-size:13px">重新搜索</button>';
  }
  return '<div class="search-empty"><div class="search-empty-text">' + escHtml(message || '没有结果') + '</div>' + retryBtn + '</div>';
}
function readSearchHistory() {
  try {
    var raw = JSON.parse(localStorage.getItem(SEARCH_HISTORY_STORE_KEY) || '[]');
    return Array.isArray(raw) ? raw.map(function(v){ return String(v || '').trim(); }).filter(Boolean).slice(0, 10) : [];
  } catch (e) {
    return [];
  }
}
function writeSearchHistory(items) {
  try { localStorage.setItem(SEARCH_HISTORY_STORE_KEY, JSON.stringify((items || []).slice(0, 10))); } catch (e) {}
}
function rememberSearchQuery(q) {
  q = String(q || '').trim();
  if (!q) return;
  var items = readSearchHistory().filter(function(item){ return item.toLowerCase() !== q.toLowerCase(); });
  items.unshift(q);
  writeSearchHistory(items);
}
function renderSearchHistory() {
  var items = readSearchHistory();
  if (!items.length) {
    $results.innerHTML = '';
    $results.classList.remove('show');
    return false;
  }
  $results.innerHTML =
    '<div class="search-history">' +
      '<div class="search-history-head"><span>搜索历史</span><button class="search-history-clear" type="button" data-clear-history="1">清空</button></div>' +
      '<div class="search-history-list">' +
        items.map(function(q){ return '<button class="search-history-chip" type="button" data-history-query="' + escAttr(q) + '">' + escHtml(q) + '</button>'; }).join('') +
      '</div>' +
    '</div>';
  $results.classList.add('show');
  if (typeof updateSearchPillGlassDisplacementMap === 'function') requestAnimationFrame(updateSearchPillGlassDisplacementMap);
  return true;
}
function clearSearchHistory() {
  writeSearchHistory([]);
  renderSearchHistory();
}
function runSearchHistory(q) {
  q = String(q || '').trim();
  if (!q) return;
  $input.value = q;
  if (typeof setPeek === 'function') setPeek(document.getElementById('search-area'), true, 'search');
  doSearch(q);
  $input.focus();
}
function syncSearchModePriorityTitle() {
  try {
    var btn = document.getElementById('search-mode-song');
    if (btn) btn.title = '搜索本机导入的音乐';
  } catch (_) {}
}
function updateSearchModeTabs() {
  var tabs = document.querySelectorAll('#search-mode-tabs button');
  for (var i = 0; i < tabs.length; i++) {
    var btn = tabs[i];
    var id = String(btn.id || '');
    var mode = id.indexOf('search-mode-') === 0 ? id.slice('search-mode-'.length) : '';
    var active = !!mode && (mode === 'song' || mode === 'local');
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  if ($input) $input.placeholder = '搜索本地歌曲、歌手…';
  requestAnimationFrame(function () {
    if (typeof updateSearchPillGlassDisplacementMap === 'function') updateSearchPillGlassDisplacementMap();
  });
}
function setSearchMode(mode) {
  searchMode = 'local';
  updateSearchModeTabs();
  clearSearchResults();
  var searchArea = document.getElementById('search-area');
  if (searchArea) setPeek(searchArea, true, 'search');
  var q = $input ? $input.value.trim() : '';
  if (q) doSearch(q);
  else renderSearchHistory();
}

function songProviderKey(song) {
  return 'local';
}
function songSourceTagHtml(song, opts) {
  return '<span class="source-tag local-source">本地</span>';
}
function controlSourceProviders() {
  return ['local'];
}
function controlSourceProviderTitle(provider) {
  return '本地曲库';
}
function controlSourceSearchUrl(provider, query) {
  return '';
}
function ensureControlSourceSwitcher() {}
function currentControlSong() {
  return typeof currentCoverSong === 'function' ? currentCoverSong() : null;
}
function controlSourceSwitchQuery(song) {
  return song ? String(song.name || '').trim() : '';
}
function controlSourcePositionSwitcher(anchor) {}
function closeControlSourceSwitcher() {}
function toggleControlSourceSwitcher(e) {
  if (e && e.stopPropagation) e.stopPropagation();
  showToast('本地版只有本地曲库这一个音源');
}
function renderControlSourceSwitcher(matches) {}

function openSearchResultArtist(index) {
  showToast('本地版不提供在线歌手页');
}
function searchResultMetaHtml(song, index) {
  var bits = [];
  if (song && song.artist) bits.push(song.artist);
  if (song && song.album) bits.push(song.album);
  return escHtml(bits.join(' · ') || '本地文件');
}

function renderSongSearchResults(songs) {
  playlist = songs || [];
  $results.innerHTML = playlist.map(function(s, i){
    var sourceTag = songSourceTagHtml(s);
    var thumb = songCoverSrc(s, 80);
    var imgTag = thumb
      ? imgTagFromSrc(thumb, 'loading="lazy" onerror="mineradioCoverFallback(this)"')
      : '<div style="width:40px;height:40px;border-radius:6px;background:rgba(255,255,255,0.06);flex-shrink:0"></div>';
    return '<div class="search-result local-source">' +
      '<div style="display:flex;align-items:center;gap:12px;flex:1;min-width:0" onclick="playSearchResult(' + i + ')">' +
        imgTag +
        '<div class="search-result-info">' +
          '<div class="search-result-title">' + escHtml(s.name || '') + sourceTag + '</div>' +
          '<div class="search-result-meta">' + searchResultMetaHtml(s, i) + '</div>' +
        '</div>' +
      '</div>' +
      '<button class="song-action-btn' + (isSongLiked(s) ? ' liked' : '') + '" data-like-index="' + i + '" title="' + (isSongLiked(s) ? '取消红心' : '红心喜欢') + '" onclick="event.stopPropagation();toggleLikeSearchResult(' + i + ')">' + heartIconSvg() + '</button>' +
      '<button class="song-action-btn" title="收藏到歌单" onclick="event.stopPropagation();collectSearchResult(' + i + ')">' + playlistPlusIconSvg() + '</button>' +
      '<button class="add-btn" title="下一首播放" onclick="event.stopPropagation();queueSearchResult(' + i + ')">+</button>' +
    '</div>';
  }).join('');
  $results.classList.add('show');
  syncLikeStatusForSongs(playlist);
  if (window.gsap) animateListItems($results, '.search-result', { x: 0, y: 6, stagger: 0.012, duration: 0.18, limit: 18 });
  syncSearchAreaResultState();
}

function localSearchSongs(q) {
  var query = String(q || '').trim().toLowerCase();
  if (!query) return [];
  var terms = query.split(/\s+/).filter(Boolean);
  var source = Array.isArray(persistentLocalLibraryTracks) ? persistentLocalLibraryTracks : [];
  return source.filter(function (song) {
    if (!song) return false;
    var hay = [song.name, song.title, song.artist, song.album, song.fileName]
      .map(function (v) { return String(v || '').toLowerCase(); }).join(' ');
    return terms.every(function (term) { return hay.indexOf(term) >= 0; });
  }).slice(0, 300);
}

async function doSearch(q, opts) {
  opts = opts || {};
  q = String(q || '').trim();
  if (!q) {
    invalidatePendingMusicSearch();
    renderSearchHistory();
    return;
  }
  syncSearchModePriorityTitle();
  if (searchAbort) { try { searchAbort.abort(); } catch (_) {} }
  searchAbort = null;
  var requestSeq = ++searchRequestSeq;
  searchRetryContext = { q: q, mode: 'local' };
  searchLastResultQuery = q;
  searchPageState = { q: q, mode: 'local', songs: [], exhausted: true, loading: false };
  $results.innerHTML = searchEmptyHtml('正在搜索本地曲库…', { loading: true });
  $results.classList.add('show');
  rememberSearchQuery(q);
  var songs = localSearchSongs(q);
  if (requestSeq !== searchRequestSeq || ($input && $input.value.trim() !== q)) return;
  if (!songs.length) {
    playlist = [];
    $results.innerHTML = searchEmptyHtml('本地曲库里没有找到相关歌曲，先导入音乐试试');
    $results.classList.add('show');
    syncSearchAreaResultState();
    return;
  }
  renderSongSearchResults(songs);
}
function retryMusicSearch() {
  var ctx = searchRetryContext;
  if (!ctx || !ctx.q) return;
  if ($input) $input.value = ctx.q;
  doSearch(ctx.q);
}
function searchResultFooterHtml(state) {
  return '';
}
function loadNextMusicSearchPage(expectedKey) {
  return false;
}
function setMusicSearchLoadMoreButtonLoading(loading) {}
