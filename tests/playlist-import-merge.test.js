'use strict';

/*
 * 歌单合并守卫（2026-12-02）
 *
 * 背景：面板里有两套用户自建歌单——localStorage 的「本地歌单」（可导入/导出）
 * 与主进程 built-in-playlists.json 的「Mineradio 内置歌单」（可混平台、不能备份）。
 * 入口分居工具栏与分组标题，同一概念两条链路，用户看到的是一对重复按钮。
 *
 * 合并后：内置歌单是唯一存储，导入/导出/迁移/AI 落点都走它，本地歌单分组隐藏。
 * 这里的断言分两类：
 *   1) 后端行为：导入四种输入形状、重名加后缀、空歌单跳过、导出可再导回；
 *   2) 接线：不能留下第二套入口或第二条写入路径（这类回归不报错，只是分裂）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { BuiltInPlaylistLibrary } = require(path.join(ROOT, 'desktop/built-in-playlist-library.js'));

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function tempLibrary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mineradio-bi-'));
  return new BuiltInPlaylistLibrary({ userDataPath: dir });
}

const SONG_A = { provider: 'netease', id: '1001', name: '晴天', artist: '周杰伦' };
const SONG_B = { provider: 'kugou', hash: 'abc123', name: '夜曲', artist: '周杰伦' };

test('导入接受数组 / {playlists} / 单歌单 / 旧本地格式四种形状', async () => {
  const shapes = [
    [{ name: '数组', songs: [SONG_A] }],
    { playlists: [{ name: '包一层', songs: [SONG_A] }] },
    { name: '单对象', songs: [SONG_A] },
    { app: 'mineradio', type: 'local-playlist', name: '旧本地格式', songs: [SONG_A, SONG_B] }
  ];
  for (const payload of shapes) {
    const lib = tempLibrary();
    const result = await lib.importPlaylists(payload);
    assert.equal(result.ok, true);
    assert.equal(result.imported, 1, 'shape failed: ' + JSON.stringify(payload).slice(0, 60));
    assert.equal(lib.listSync().count, 1);
  }
});

test('重名不覆盖：追加 (2) 后缀，两条都在', async () => {
  const lib = tempLibrary();
  await lib.importPlaylists({ name: '我的歌单', songs: [SONG_A] });
  const second = await lib.importPlaylists({ name: '我的歌单', songs: [SONG_B] });
  const names = lib.listSync().playlists.map((pl) => pl.name).sort();
  assert.deepEqual(names, ['我的歌单', '我的歌单 (2)']);
  assert.deepEqual(second.importedNames, ['我的歌单 (2)']);
});

test('空歌单与坏曲目跳过，且如实计数', async () => {
  const lib = tempLibrary();
  const result = await lib.importPlaylists({
    playlists: [
      { name: '空的', songs: [] },
      { name: '全是坏数据', songs: [{ name: '没有音源标识' }] },
      { name: '好的', songs: [SONG_A, { name: '坏的一条' }] }
    ]
  });
  assert.equal(result.imported, 1);
  assert.equal(result.skipped, 2);
  assert.equal(result.emptyPlaylists, 2);
  assert.equal(lib.listSync().playlists[0].trackCount, 1, '坏曲目不能占用条目');
});

test('同一歌单内重复曲目只保留一条', async () => {
  const lib = tempLibrary();
  await lib.importPlaylists({ name: '去重', songs: [SONG_A, SONG_A, SONG_B] });
  const page = lib.page(lib.listSync().playlists[0].id, { limit: 10 });
  assert.equal(page.total, 2);
});

test('导出再导回：曲目数与身份不变', async () => {
  const source = tempLibrary();
  await source.importPlaylists({ name: '备份源', songs: [SONG_A, SONG_B] });
  const id = source.listSync().playlists[0].id;
  const exported = source.exportPayload(id);
  assert.equal(exported.ok, true);
  assert.equal(exported.payload.type, 'built-in-playlist');
  assert.equal(exported.payload.songs.length, 2);

  const target = tempLibrary();
  const restored = await target.importPlaylists(exported.payload);
  assert.equal(restored.imported, 1);
  const page = target.page(target.listSync().playlists[0].id, { limit: 10 });
  assert.deepEqual(page.tracks.map((t) => t.builtInIdentity).sort(), ['kugou:abc123', 'netease:1001']);
});

test('导出不存在的歌单给出明确错误码', () => {
  const lib = tempLibrary();
  assert.deepEqual(lib.exportPayload('000000000000000000000000'), { ok: false, error: 'BUILT_IN_PLAYLIST_NOT_FOUND' });
});

test('界面只剩一个导入入口，本地歌单分组迁移后隐藏', () => {
  const html = read('public/index.html');
  const panel = read('public/js/modules/06-lyrics/02-playlist-detail.js');
  const migration = read('public/js/modules/06-lyrics/00a-local-playlist-migration.js');
  const loader = read('public/js/index-loader.js');
  const builtInRenderer = read('public/js/modules/06-lyrics/00-built-in-playlists.js');
  const aiSave = read('public/js/modules/05-playback/03d-home-ai-playlist.js');

  // 唯一入口：面板工具栏只有一个「＋ 歌单」，导入是同一个弹窗里的次选项
  assert.match(html, /onclick="promptCreateBuiltInPlaylist\(\)"/);
  assert.equal(/导入歌单文件/.test(html), false, '导入不该再占独立工具栏按钮');
  assert.match(html, /id="builtin-prompt-import"/);
  assert.match(builtInRenderer, /options\.importAction/);
  assert.match(builtInRenderer, /pickBuiltInPlaylistImportFile\(\)/, '弹窗里的导入项必须真的接到导入流程');
  assert.equal(/data-pl-local-import/.test(panel), false, '旧的「导入歌单」入口必须移除，否则又是两套');
  // 内置歌单详情可以导出（原来只有本地歌单能备份）
  assert.match(panel, /data-pl-detail-export/);
  assert.match(panel, /exportBuiltInPlaylistFile/);
  // 迁移成功后本地分组不渲染
  assert.match(panel, /localPlaylistsMigrated\(\)/);
  // 迁移模块必须进加载清单，否则永远不会跑
  assert.match(loader, /06-lyrics\/00a-local-playlist-migration\.js/);
  assert.match(migration, /async function migrateLocalPlaylistsToBuiltIn/);
  assert.match(migration, /markLocalPlaylistsMigrated\(\)/, '迁移成功必须落 flag');
  assert.match(migration, /removeItem\(LOCAL_PLAYLIST_STORE_KEY\)/, '迁完要清原 key，否则 flag 丢失后会重复导入 (2)/(3) 副本');
  // AI 歌单落点改内置，不能再写 localStorage 那套
  assert.equal(/createLocalPlaylist\(/.test(aiSave), false, 'AI 歌单不能再写本地歌单');
  assert.match(aiSave, /importBuiltInPlaylistsFromPayload/);
  assert.match(builtInRenderer, /function pickBuiltInPlaylistImportFile/);
});
