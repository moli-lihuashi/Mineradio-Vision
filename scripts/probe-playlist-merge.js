'use strict';
/**
 * 真 Electron 探针：歌单合并（本地歌单 → Mineradio 内置歌单）端到端验证。
 *
 * 验的是「合并后只剩一套」这件事本身，不是静态字符串：
 *   1. 旧 localStorage 歌单能被迁移进主进程歌单库（空歌单跳过、结果如实计数）
 *   2. 迁移成功后落 flag，面板上「本地歌单」分组与旧导入入口都不再出现
 *   3. 内置歌单可导出（原来只有本地歌单能备份），导出内容能再导回
 *   4. 导入重名追加 (2)，不覆盖已有歌单
 *   5. 面板工具栏确实只有「+ 新建歌单」与「导入歌单文件」两个入口
 *
 * 隔离：独立 user-data-dir + MINERADIO_LOCAL_LIBRARY_DIR（曲库根目录不吃 user-data-dir）。
 * 用法：node scripts/probe-playlist-merge.js
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'Mineradio', 'Mineradio.exe');
const PORT = 9431;
const OUT_DIR = path.join(ROOT, '_debug-archive', '2026-12-02-playlist-merge');
const USER_DATA = path.join(OUT_DIR, 'userdata');

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function httpJson(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: urlPath }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('bad json')); } });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { req.destroy(new Error('timeout')); });
  });
}

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('ws error'));
  });
}

let msgId = 0;
function send(ws, method, params) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    const onMsg = ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      if (m.error) reject(new Error(method + ' → ' + JSON.stringify(m.error)));
      else resolve(m.result);
    };
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error(method + ' 超时'));
    }, 30000);
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}

async function evalJs(ws, expr) {
  const r = await send(ws, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r && r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('eval threw: ' + (d.text || '') + ' ' + ((d.exception && d.exception.description) || ''));
  }
  return r && r.result ? r.result.value : undefined;
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail ? '  — ' + detail : ''));
}

async function shot(ws, file) {
  const r = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT_DIR, file), Buffer.from(r.data, 'base64'));
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.MINERADIO_LOCAL_LIBRARY_DIR = path.join(OUT_DIR, 'library');

  const child = spawn(EXE, [
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + USER_DATA,
    '--no-first-run',
    '--no-default-browser-check'
  ], { env, detached: false, stdio: 'ignore' });

  let ws;
  try {
    let target = null;
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      try {
        const list = await httpJson('/json/list');
        target = (list || []).find(t => t.type === 'page' && /127\.0\.0\.1:\d+/.test(t.url || ''));
        if (target && target.webSocketDebuggerUrl) break;
      } catch (_) {}
      await delay(400);
    }
    if (!target) throw new Error('没等到渲染页');

    ws = await wsConnect(target.webSocketDebuggerUrl);
    await send(ws, 'Runtime.enable');
    await send(ws, 'Page.enable');

    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await evalJs(ws, '!!window.__mineradioCoreModulesReady');
      if (ready) break;
      await delay(500);
    }
    check('核心模块就绪', !!ready);

    // 进主界面（开屏是点击门闩）
    const box = await evalJs(ws, `(function(){var s=document.getElementById('splash');if(!s)return null;var r=s.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),w:Math.round(r.width)};})()`);
    if (box && box.w > 0) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send(ws, 'Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
      }
    }
    let splashGone = false;
    for (let i = 0; i < 60; i++) {
      splashGone = await evalJs(ws, `!/splash-active/.test(document.body.className)`);
      if (splashGone) break;
      await delay(500);
    }
    check('进入主界面', !!splashGone);
    await delay(1200);

    // 1. 造一份旧本地歌单，清掉迁移 flag，手动触发迁移
    const seeded = await evalJs(ws, `(function(){
      var storeKey = 'mineradio-local-playlists-v1';
      localStorage.setItem(storeKey, JSON.stringify({ version:1, playlists: [
        { id:'lp-probe-1', name:'旧本地歌单', cover:'', songs:[
          { provider:'netease', id:'2001', name:'旧歌一', artist:'测试' },
          { provider:'netease', id:'2002', name:'旧歌二', artist:'测试' }
        ]},
        { id:'lp-probe-2', name:'空的旧歌单', cover:'', songs:[] }
      ]}));
      localStorage.removeItem('mineradio-local-playlists-migrated-v1');
      localStorage.removeItem('mineradio-local-playlists-migration-backup-v1');
      return listLocalPlaylists().length;
    })()`);
    check('注入旧本地歌单（2 个）', seeded === 2, 'count=' + seeded);

    const migrated = await evalJs(ws, `(async function(){
      var r = await migrateLocalPlaylistsToBuiltIn();
      return { imported: r && r.imported, skipped: r && r.skipped, empty: r && r.emptyPlaylists,
        flag: localPlaylistsMigrated(),
        names: (builtInPlaylists || []).map(function(p){ return p.name; }),
        backup: !!localStorage.getItem('mineradio-local-playlists-migration-backup-v1'),
        legacyKept: listLocalPlaylists().length };
    })()`);
    check('迁移把有内容的歌单写进内置库', migrated && migrated.imported === 1 && migrated.names.includes('旧本地歌单'), JSON.stringify(migrated));
    check('空歌单被跳过且不虚报成功', migrated && migrated.skipped === 1, 'skipped=' + (migrated && migrated.skipped));
    check('迁移后落 flag 并留 backup key', !!(migrated && migrated.flag && migrated.backup));
    check('旧数据移进 backup key（可回滚、原 key 已清空）', !!(migrated && migrated.legacyKept === 0 && migrated.backup), 'legacy=' + (migrated && migrated.legacyKept) + ' backup=' + (migrated && migrated.backup));

    // 2. 面板：本地分组消失、唯一入口
    const panel = await evalJs(ws, `(function(){
      if (typeof renderUserPlaylistsList === 'function') renderUserPlaylistsList({ reset: true });
      var pane = document.getElementById('pl-pane');
      var labels = Array.prototype.map.call(document.querySelectorAll('#pl-list .pl-section-label'), function(el){ return (el.textContent||'').trim(); });
      var toolbar = Array.prototype.map.call(document.querySelectorAll('#pl-pane .queue-toolbar button'), function(b){ return (b.textContent||'').trim(); });
      return {
        labels: labels,
        toolbar: toolbar,
        legacyImportButtons: document.querySelectorAll('[data-pl-local-import]').length,
        hasBuiltInSection: labels.some(function(t){ return /Mineradio 内置歌单/.test(t); }),
        hasLocalSection: labels.some(function(t){ return /^本地歌单$/.test(t); })
      };
    })()`);
    check('面板出现 Mineradio 内置歌单分组', !!(panel && panel.hasBuiltInSection), JSON.stringify(panel && panel.labels));
    check('本地歌单分组已隐藏', !!(panel && !panel.hasLocalSection));
    check('旧「导入歌单」按钮已不存在', !!(panel && panel.legacyImportButtons === 0));
    const songbookButtons = (panel && panel.toolbar || []).filter(t => /歌单/.test(t));
    check('工具栏只剩一个歌单入口（导入不再单列）', songbookButtons.length === 1 && /歌单/.test(songbookButtons[0]), JSON.stringify(panel && panel.toolbar));

    // 同一个入口里能选「从文件导入」
    const modalState = await evalJs(ws, `(async function(){
      var btn = Array.prototype.find.call(document.querySelectorAll('#pl-pane .queue-toolbar button'), function(b){ return /歌单/.test(b.textContent||''); });
      if (!btn) return { err: 'no-entry' };
      btn.click();
      await new Promise(function(r){ setTimeout(r, 350); });
      var mask = document.getElementById('builtin-prompt-modal');
      var imp = document.getElementById('builtin-prompt-import');
      var shown = !!(mask && (mask.classList.contains('show') || getComputedStyle(mask).display !== 'none'));
      var importVisible = !!(imp && !imp.hidden && imp.getClientRects().length > 0);
      var cancel = document.getElementById('builtin-prompt-cancel');
      if (cancel) cancel.click();
      return { shown: shown, importVisible: importVisible, importLabel: imp ? (imp.textContent||'').trim() : '' };
    })()`);
    check('点歌单入口弹出新建弹窗，且带「从文件导入」次选项', !!(modalState && modalState.shown && modalState.importVisible), JSON.stringify(modalState));

    // 3. 导出 → 再导回
    const roundTrip = await evalJs(ws, `(async function(){
      var target = (builtInPlaylists || []).filter(function(p){ return p.name === '旧本地歌单'; })[0];
      if (!target) return { err: 'no-built-in' };
      var exported = await window.desktopWindow.exportBuiltInPlaylist(target.id);
      if (!exported || exported.ok !== true) return { err: 'export-failed', detail: exported };
      var songs = (exported.payload && exported.payload.songs) || [];
      var back = await importBuiltInPlaylistsFromPayload(exported.payload);
      return { songCount: songs.length, type: exported.payload.type, importedAgain: back && back.imported,
        nameAfter: back && back.importedNames && back.importedNames[0],
        total: (builtInPlaylists || []).length };
    })()`);
    check('内置歌单可导出且曲目完整', !!(roundTrip && roundTrip.songCount === 2 && roundTrip.type === 'built-in-playlist'), JSON.stringify(roundTrip));
    check('导出内容可再导回，重名加 (2)', !!(roundTrip && roundTrip.importedAgain === 1 && /旧本地歌单 \(2\)/.test(roundTrip.nameAfter || '')), 'name=' + (roundTrip && roundTrip.nameAfter));

    // 4. 打开歌单面板截图
    await evalJs(ws, `(function(){ try { if (typeof setPeek === 'function') setPeek(document.getElementById('playlist-panel'), true, 'pl'); else if (typeof togglePlaylistPanel === 'function') togglePlaylistPanel(true); } catch(e){} return 1; })()`);
    await delay(900);
    await shot(ws, '01-playlist-panel.png');

    // 5. 自动迁移：造一条新的旧数据 + 清 flag，刷新页面（等价下次启动），等模块自己跑
    await evalJs(ws, `(function(){
      var storeKey = 'mineradio-local-playlists-v1';
      var raw = JSON.parse(localStorage.getItem(storeKey) || '{"version":1,"playlists":[]}');
      raw.playlists.push({ id:'lp-probe-3', name:'重启前的老歌单', cover:'', songs:[{ provider:'netease', id:'3001', name:'老歌三', artist:'测试' }] });
      localStorage.setItem(storeKey, JSON.stringify(raw));
      localStorage.removeItem('mineradio-local-playlists-migrated-v1');
      return raw.playlists.length;
    })()`);
    await send(ws, 'Page.reload', { ignoreCache: false });
    let autoDone = null;
    for (let i = 0; i < 30; i++) {
      await delay(1000);
      try {
        autoDone = await evalJs(ws, `(function(){
          if (typeof localPlaylistsMigrated !== 'function') return null;
          var names = (typeof builtInPlaylists !== 'undefined' ? builtInPlaylists : []).map(function(p){ return p.name; });
          return { flag: localPlaylistsMigrated(), names: names };
        })()`);
      } catch (_) { autoDone = null; }
      if (autoDone && autoDone.flag && (autoDone.names || []).indexOf('重启前的老歌单') >= 0) break;
    }
    const dupCopies = (autoDone && autoDone.names || []).filter(n => /^旧本地歌单 \(\d+\)$/.test(n)).length;
    check('刷新（等价重启）后自动迁移新老歌单，且不重复导旧批次',
      !!(autoDone && autoDone.flag && (autoDone.names || []).indexOf('重启前的老歌单') >= 0 && dupCopies === 1),
      JSON.stringify(autoDone));

    const fails = checks.filter(c => !c.ok);
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify({ migrated, panel, roundTrip, checks }, null, 2));
    console.log('\n' + (fails.length ? fails.length + ' 项失败' : '全部 ' + checks.length + ' 项通过'));
    process.exitCode = fails.length ? 1 : 0;
  } finally {
    try { if (ws) ws.close(); } catch (_) {}
    try { child.kill(); } catch (_) {}
  }
}

main().catch(e => { console.error('探针失败：' + (e && e.stack || e)); process.exitCode = 1; });
