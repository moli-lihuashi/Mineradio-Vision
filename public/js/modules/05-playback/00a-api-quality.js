// ============================================================
//  API 助手（模块：public/js/modules/01-api/00-mineradio-api.js）
// ============================================================
var apiJson = Mineradio.api.apiJson;
var escHtml = Mineradio.api.escHtml;
var escAttr = Mineradio.api.escAttr;
var imgTagFromSrc = Mineradio.api.imgTagFromSrc;
var mineradioCoverFallback = Mineradio.api.mineradioCoverFallback;

// 本地曲库直接播放源文件，音质选项只用于展示当前文件信息。
function normalizePlaybackQuality(value) {
  return 'original';
}
function playbackQualityLabel(value) {
  return '原文件';
}
function playbackQualityShortLabel(value) {
  return 'FILE';
}
function playbackQualityRank(value) {
  return 1;
}
function playbackQualityWasDowngraded(requested, resolved) {
  return false;
}
function playbackBitrateLabel(br) {
  br = Number(br) || 0;
  if (!br) return '';
  if (br >= 1000000) return (br / 1000000).toFixed(br >= 2000000 ? 1 : 2).replace(/\.0+$/, '') + ' Mbps';
  return Math.round(br / 1000) + ' kbps';
}
function playbackResolvedQualityText(data) {
  data = data || {};
  var br = playbackBitrateLabel(data.br);
  return br ? ('原文件 · ' + br) : '原文件';
}
function readPlaybackQualityPreference() {
  return 'original';
}
function savePlaybackQualityPreference() {}
function currentPlaybackQualityProvider() {
  return 'local';
}
function updateQualityOptionText(provider) {
  document.querySelectorAll('.quality-option').forEach(function(option){
    var span = option.querySelector('span');
    var small = option.querySelector('small');
    if (span) span.textContent = '原文件';
    if (small) small.textContent = '直接播放导入的文件';
  });
}
function updatePlaybackQualityUi() {
  var label = document.getElementById('quality-btn-label');
  var btn = document.getElementById('quality-btn');
  updateQualityOptionText('local');
  if (label) label.textContent = 'FILE';
  if (btn) btn.title = '本地文件直接播放，没有在线音质档位';
  document.querySelectorAll('.quality-option').forEach(function(option){
    option.classList.toggle('active', true);
    option.classList.remove('locked');
    option.disabled = false;
    option.title = '本地文件直接播放';
  });
}
function setPlaybackQuality(value) {
  playbackQuality = 'original';
  savePlaybackQualityPreference();
  updatePlaybackQualityUi();
  var wrap = document.getElementById('quality-control');
  if (wrap) wrap.classList.remove('open');
  showToast('本地曲库直接播放原文件');
}
function canReloadCurrentTrackForQuality() {
  return false;
}
function applyPlaybackQualityToCurrentTrack(nextQuality) {
  showToast('本地曲库直接播放原文件');
}
function toggleQualityPanel(e) {
  if (e) e.stopPropagation();
  var wrap = document.getElementById('quality-control');
  if (!wrap) return;
  var open = !wrap.classList.contains('open');
  wrap.classList.toggle('open', open);
  var pop = wrap.querySelector('.quality-popover');
  if (pop && window.MineradioMotion && typeof window.MineradioMotion.springPopover === 'function') {
    window.MineradioMotion.springPopover(pop, open);
  }
}
function bindQualityControl() {
  var wrap = document.getElementById('quality-control');
  if (wrap) {
    wrap.addEventListener('mouseenter', function(){
      wrap.classList.add('open');
      var pop = wrap.querySelector('.quality-popover');
      if (pop && window.MineradioMotion && typeof window.MineradioMotion.springPopover === 'function') {
        window.MineradioMotion.springPopover(pop, true);
      }
    });
    wrap.addEventListener('mouseleave', function(){
      setTimeout(function(){
        if (!wrap.matches(':hover')) {
          wrap.classList.remove('open');
          var pop = wrap.querySelector('.quality-popover');
          if (pop && window.MineradioMotion && typeof window.MineradioMotion.springPopover === 'function') {
            window.MineradioMotion.springPopover(pop, false);
          }
        }
      }, 260);
    });
  }
  document.addEventListener('click', function(e){
    if (wrap && !wrap.contains(e.target)) {
      wrap.classList.remove('open');
      var pop = wrap.querySelector('.quality-popover');
      if (pop && window.MineradioMotion && typeof window.MineradioMotion.springPopover === 'function') {
        window.MineradioMotion.springPopover(pop, false);
      }
    }
    if (typeof closePlayerQuickMenuUnless === 'function') closePlayerQuickMenuUnless(e.target);
  });
  updatePlaybackQualityUi();
}
