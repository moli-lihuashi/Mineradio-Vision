'use strict';

/*
 * 本地音乐导入链路守卫（2026-12-02，GitHub issue #2 复盘）
 *
 * 用户「花了 20 分钟不知道怎么把本地音乐放出来」。实测发现三层问题叠在一起，
 * 任何一层单独回归都会让导入重新变成「文件进了曲库但不出声 / 根本找不到入口」：
 *
 *   1) importLocalAudioSongs 只有调用没有定义 —— 上游 05-upload-dragdrop.js 移植时漏了函数体，
 *      选完文件走到这里就 ReferenceError：曲库写入成功、队列与播放全不发生。
 *   2) 主窗 CSP 的 img-src / media-src 没有 mineradio-local: —— 即使队列装好，
 *      <audio src="mineradio-local://..."> 也被 CSP 静默拦掉（duration 恒 null、永不出声）。
 *      浮窗页 widget.html 早就白名单了该 scheme，主窗漏配。
 *   3) 首页没有任何可点的本地导入入口 —— 旧发现区 fallback 卡片依赖 #home-tile-row，
 *      而现版首页 DOM 已不含该容器（死代码），新用户只剩一个无文字的上传图标。
 *
 * 这三条都做静态断言：它们都是「不报错、只是不工作」的形态，靠运行时才发现代价太高。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const uploadJs = fs.readFileSync(path.join(ROOT, 'public/js/modules/06-lyrics/05-upload-dragdrop.js'), 'utf8');
const homeActionsJs = fs.readFileSync(path.join(ROOT, 'public/js/modules/05-playback/05-home-actions.js'), 'utf8');

test('导入落点函数有定义（不只是有调用）', () => {
  const calls = (uploadJs.match(/importLocalAudioSongs\s*\(/g) || []).length;
  const definition = /(?:async\s+)?function\s+importLocalAudioSongs\s*\(/.test(uploadJs)
    || /(?:var|let|const)\s+importLocalAudioSongs\s*=/.test(uploadJs);
  assert.ok(calls > 0, '应保留既有调用点');
  assert.ok(definition, 'importLocalAudioSongs 必须有函数体，否则导入必抛 ReferenceError');
});

test('导入落点走统一起播链路（queue + playQueueAt）', () => {
  const body = uploadJs.slice(uploadJs.indexOf('function importLocalAudioSongs'));
  const fn = body.slice(0, body.indexOf('\n}\n') + 3);
  assert.match(fn, /playQueue\s*=/, '必须装配 playQueue');
  assert.match(fn, /await\s+playQueueAt\(/, '必须经 playQueueAt 起播，不要自己 new Audio');
});

test('主窗 CSP 放行 mineradio-local:（img 与 media 都要）', () => {
  const meta = html.match(/http-equiv="Content-Security-Policy"[\s\S]{0,2000}?content="([^"]+)"/);
  assert.ok(meta, 'index.html 应有 CSP meta');
  const policy = meta[1];
  const directive = name => {
    const m = policy.match(new RegExp('(?:^|;)\\s*' + name + '\\s+([^;]+)'));
    return m ? m[1] : '';
  };
  assert.match(directive('media-src'), /mineradio-local:/, 'media-src 缺 mineradio-local: 时本地曲永远不出声');
  assert.match(directive('img-src'), /mineradio-local:/, 'img-src 缺 mineradio-local: 时本地封面裂图');
});

test('导入音乐入口在歌单面板里（首页不再单独放按钮）', () => {
  const pane = html.slice(html.indexOf('id="pl-pane"'), html.indexOf('id="lx-pane"'));
  const btn = pane.match(/<button[^>]*onclick="openHomeLocalImport\(\)"[^>]*>([^<]*)</);
  assert.ok(btn, '歌单面板应有「导入音乐」按钮，不能只靠无文字的上传图标');
  assert.match(btn[1], /导入音乐/);
  assert.equal(/home-import-btn/.test(html), false, '首页那颗按钮已挪走，别留两处入口');
  assert.match(homeActionsJs, /function openHomeLocalImport\s*\(|openHomeLocalImport\s*=/, 'openHomeLocalImport 必须有实现（05-home-actions.js）');
});
