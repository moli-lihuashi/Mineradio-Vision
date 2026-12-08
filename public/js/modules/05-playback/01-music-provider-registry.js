// =============================================================================
// 音乐源适配层（本地版）
// 本地曲库是唯一音源：所有取址、歌词、歌单都走本机。
// =============================================================================
var MUSIC_PROVIDER_KEYS = ['local'];

function normalizeMusicProviderKey(provider) {
  return 'local';
}

function getMusicProviderKey(keyOrSong) {
  return 'local';
}

function providerLabel(key) {
  return '本地曲库';
}

function normalizePlaylistProvider(provider) {
  if (provider === 'mineradio') return 'mineradio';
  return 'local';
}

function playlistProviderLabel(provider) {
  provider = normalizePlaylistProvider(provider);
  return provider === 'mineradio' ? 'MR' : 'LOCAL';
}

function playlistTracksEndpoint(provider, pid, params) {
  return '';
}

function lyricEndpointForSong(songOrId) {
  return '';
}

function resolveProviderRequestedQuality(song, opts) {
  return { provider: 'local', quality: 'original', qualityParam: '' };
}

function providerPlayUrlEndpoint(song, opts) {
  return '';
}

// 本地版没有任何第三方音源兜底。
function lxSourceFallbackEnabled() {
  return false;
}

function searchProviderUrl(provider, q, limit, offset) {
  return '';
}

function collectPlaylistEndpoint(provider) {
  return '';
}

function collectPlaylistRequest(provider, id, collected, extra) {
  return null;
}

function getMusicProvider(keyOrSong) {
  return {
    key: 'local',
    label: '本地曲库',
    searchUrl: function () { return ''; },
    collectPlaylistUrl: ''
  };
}
