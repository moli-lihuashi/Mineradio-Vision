// ============================================================
//  本地歌单 → Mineradio 歌单 一次性迁移（2026-12-02）
//
//  背景：左侧歌单面板里有两套「用户自建歌单」——localStorage 的「本地歌单」
//  与主进程 built-in-playlists.json 的「Mineradio 内置歌单」，入口分居工具栏与
//  分组标题，语义重复（新建写一套、AI 歌单存另一套、只有一套能导出备份）。
//  合并方案：只保留内置歌单，本地歌单里的内容迁过去后隐藏该分组。
//
//  三条硬约束：
//    1) 只在成功后才打 flag。失败（主进程不可用 / 写盘失败 / 超限）不打，
//       下次启动重试，老数据照常显示——不能出现「迁了一半、两边都看不到」。
//    2) 旧数据不丢：迁移成功后把原 key 内容整体写进 backup key，再清原 key；
//       backup 写失败就原样留着（不重复导）。
//    3) 效果层（壁纸舞台）不跑：那里的 IPC 来源不是主窗口，调用只会被拒。
// ============================================================
var LOCAL_PLAYLIST_MIGRATION_FLAG = 'mineradio-local-playlists-migrated-v1';
var LOCAL_PLAYLIST_MIGRATION_BACKUP_KEY = 'mineradio-local-playlists-migration-backup-v1';

function localPlaylistsMigrated() {
  try { return localStorage.getItem(LOCAL_PLAYLIST_MIGRATION_FLAG) === '1'; } catch (_) { return true; }
}
function markLocalPlaylistsMigrated() {
  try { localStorage.setItem(LOCAL_PLAYLIST_MIGRATION_FLAG, '1'); } catch (_) {}
}

async function migrateLocalPlaylistsToBuiltIn() {
  if (localPlaylistsMigrated()) return { skipped: 'already-migrated' };
  if (typeof isWallpaperStagePage === 'function' && isWallpaperStagePage()) return { skipped: 'stage-page' };
  if (typeof listLocalPlaylists !== 'function') return { skipped: 'legacy-store-missing' };
  var legacy = [];
  try { legacy = listLocalPlaylists() || []; } catch (_) { legacy = []; }
  if (!legacy.length) {
    markLocalPlaylistsMigrated();
    return { skipped: 'nothing-to-migrate' };
  }
  if (typeof importBuiltInPlaylistsFromPayload !== 'function') return { skipped: 'bridge-missing' };
  var result = await importBuiltInPlaylistsFromPayload({
    playlists: legacy.map(function (pl) {
      return { name: pl.name || '本地歌单', songs: Array.isArray(pl.songs) ? pl.songs : [] };
    })
  });
  if (!result || result.ok !== true) {
    // 不落 flag：下次启动再试，用户仍能在面板看到原来的本地歌单
    console.warn('[LocalPlaylistMigrate] failed', result && result.error);
    return { error: (result && result.error) || 'MIGRATION_FAILED' };
  }
  /* 先写 backup，再清旧 key，最后落 flag：
   *   · 留着旧 key 会让「flag 丢失后重跑」把同一批歌单再导一次（实测会出 (2)/(3) 副本）；
   *   · backup 写成功才清，写失败就原样留着（flag 仍会落，不会重复导）。
   * 数据一份不少，只是从原 key 挪到 backup key。 */
  var backupWritten = false;
  try {
    localStorage.setItem(LOCAL_PLAYLIST_MIGRATION_BACKUP_KEY, JSON.stringify({
      version: 1,
      migratedAt: Date.now(),
      playlists: legacy
    }));
    backupWritten = true;
  } catch (_) { backupWritten = false; }
  if (backupWritten && typeof LOCAL_PLAYLIST_STORE_KEY !== 'undefined') {
    try { localStorage.removeItem(LOCAL_PLAYLIST_STORE_KEY); } catch (_) {}
  }
  markLocalPlaylistsMigrated();
  if (typeof renderUserPlaylistsList === 'function' && document.getElementById('pl-list')) {
    try { renderUserPlaylistsList({ reset: true }); } catch (_) {}
  }
  if (typeof showToast === 'function' && result.imported) {
    showToast('已把 ' + result.imported + ' 个本地歌单并入「Mineradio 歌单」');
  }
  return result;
}

/* 启动时机：内置歌单的 IPC 桥在 preload 就绪后即可用，但开屏动画期间不该抢主线程。
 * 这里延迟到首屏之后跑一次，失败由上面的「不落 flag」保证下次重试。 */
(function scheduleLocalPlaylistMigration() {
  var attempt = 0;
  function run() {
    attempt += 1;
    if (localPlaylistsMigrated()) return;
    if (document.body && document.body.classList.contains('splash-active') && attempt < 20) {
      setTimeout(run, 1000);
      return;
    }
    migrateLocalPlaylistsToBuiltIn().catch(function (error) {
      console.warn('[LocalPlaylistMigrate]', error);
    });
  }
  setTimeout(run, 3200);
})();
