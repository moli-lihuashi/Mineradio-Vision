'use strict';
/**
 * 真 Electron 探针：新用户「导入本地音乐」可发现性 + 端到端可用性复测。
 *
 * 背景：GitHub issue #2 反馈「花了 20 分钟不知道怎么把本地音乐放出来」。
 * 本探针模拟全新用户（独立 user-data-dir）启动打包版：
 *   1. 首屏截图：新用户第一眼看到什么，导入入口在不在视野里
 *   2. 顶栏导入按钮是否可见可点（simple-mode / diy-mode 差异）
 *   3. 首页卡片里有没有「导入本地音乐」
 *   4. 点导入按钮 → 面板是否弹出，面板里三项动作是否可读
 *   5. 真选一个 mp3（DOM.setFileInputFiles）→ 是否真起播（audio 元素状态）
 *   6. 导入后是否写进持久化曲库（desktopWindow.listLocalMusicLibrary）
 *   7. 导入后的界面截图
 *
 * 只读 + 独立 userData，不碰用户存档。
 * 用法：node scripts/probe-local-import-ux.js
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'Mineradio', 'Mineradio.exe');
const PORT = 9421;
const OUT_DIR = path.join(ROOT, '_debug-archive', '2026-12-02-local-import-ux');
const USER_DATA = path.join(OUT_DIR, 'userdata');
const SAMPLE = path.join(ROOT, '_debug-archive', '2026-11-28-audio-quality-probe', 'sample-3s.mp3');

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function httpJson(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: urlPath }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('bad json: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { req.destroy(new Error('timeout ' + urlPath)); });
  });
}

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = e => reject(new Error('ws error: ' + (e && e.message || e)));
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
      reject(new Error(method + ' 超时（30s）'));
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
  return file;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(EXE)) throw new Error('找不到打包版：' + EXE);
  if (!fs.existsSync(SAMPLE)) throw new Error('找不到测试音频：' + SAMPLE);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  /* 曲库根目录不吃 --user-data-dir（_REAL_APP_DATA 在 setPath 之前就取定了），
   * 必须显式指向探针目录，否则会把测试曲写进用户真实曲库。 */
  env.MINERADIO_LOCAL_LIBRARY_DIR = path.join(OUT_DIR, 'library');

  const child = spawn(EXE, [
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + USER_DATA,
    '--no-first-run',
    '--no-default-browser-check'
  ], { env, detached: false, stdio: 'ignore' });

  let ws;
  try {
    // 1. 等 devtools + 页面
    let target = null;
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      try {
        const list = await httpJson('/json/list');
        /* 主窗 URL 形如 http://127.0.0.1:3000/?startupAttempt=..&token=..，不含 index.html */
        target = (list || []).find(t => t.type === 'page' && /127\.0\.0\.1:\d+/.test(t.url || ''));
        if (target && target.webSocketDebuggerUrl) break;
      } catch (_) {}
      await delay(400);
    }
    if (!target) throw new Error('没等到渲染页目标');

    ws = await wsConnect(target.webSocketDebuggerUrl);
    await send(ws, 'Runtime.enable');
    await send(ws, 'Page.enable');

    // 2. 等核心模块就绪
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await evalJs(ws, '!!window.__mineradioCoreModulesReady');
      if (ready) break;
      await delay(500);
    }
    check('核心模块就绪', !!ready);

    /* 开屏是「点击进入」门闩：必须真点一下才会进主界面（stage/wallpaper 模式才会自动放行） */
    const splashBox = await evalJs(ws, `(function(){
      var s = document.getElementById('splash');
      if (!s) return null;
      var r = s.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (splashBox && splashBox.w > 0) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send(ws, 'Input.dispatchMouseEvent', { type, x: splashBox.x, y: splashBox.y, button: 'left', clickCount: 1 });
      }
    }

    /* 等开屏结束：body 去掉 splash-active 才算真正进主界面，否则一切布局读数都是开屏态 */
    let splashGone = false;
    for (let i = 0; i < 60; i++) {
      splashGone = await evalJs(ws, `!/splash-active/.test(document.body.className)`);
      if (splashGone) break;
      await delay(500);
    }
    check('点击开屏后进入主界面', !!splashGone);
    await delay(1800);

    /* 收集控制台错误 + 未捕获异常，导入失败时能说清原因 */
    const consoleErrors = [];
    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m.method === 'Runtime.consoleAPICalled' && m.params && m.params.type === 'error') {
        consoleErrors.push((m.params.args || []).map(a => a.value != null ? String(a.value) : (a.description || '')).join(' ').slice(0, 200));
      }
      if (m.method === 'Runtime.exceptionThrown' && m.params && m.params.exceptionDetails) {
        const d = m.params.exceptionDetails;
        consoleErrors.push('[uncaught] ' + (d.text || '') + ' ' + ((d.exception && d.exception.description) || '').slice(0, 200));
      }
    });

    /* 导入链路依赖的全局函数必须存在——缺失就是硬 bug，不是「用户没找到入口」 */
    const apiProbe = await evalJs(ws, `({
      importLocalAudioSongs: typeof importLocalAudioSongs,
      playQueueAt: typeof playQueueAt,
      importLocalAudioFiles: (window.desktopWindow && typeof window.desktopWindow.importLocalMusicFiles) || 'missing'
    })`);
    check('导入链路函数存在（importLocalAudioSongs / playQueueAt）',
      apiProbe.importLocalAudioSongs === 'function' && apiProbe.playQueueAt === 'function',
      JSON.stringify(apiProbe));

    // 3. 首屏状态：模式 / 入口可见性 / 一次性提示
    const first = await evalJs(ws, `(function(){
      function info(sel){
        var el = document.querySelector(sel);
        if (!el) return { exists:false };
        var cs = getComputedStyle(el);
        var r = el.getBoundingClientRect();
        return {
          exists:true,
          display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
          w: Math.round(r.width), h: Math.round(r.height),
          x: Math.round(r.left), y: Math.round(r.top),
          inViewport: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
          title: el.getAttribute('title') || '',
          text: (el.textContent || '').trim().slice(0, 60)
        };
      }
      var tiles = [];
      var row = document.getElementById('home-tile-row');
      if (row) Array.prototype.forEach.call(row.querySelectorAll('button'), function(b){
        tiles.push((b.textContent || '').replace(/\\s+/g,' ').trim().slice(0, 40));
      });
      var tip = document.getElementById('upload-tip');
      var tipCs = tip ? getComputedStyle(tip) : null;
      return {
        bodyClass: document.body.className,
        simpleMode: document.body.classList.contains('simple-mode'),
        uploadActions: info('#upload-actions'),
        uploadBtn: info('#upload-btn'),
        searchArea: info('#search-box'),
        homeTiles: tiles,
        emptyHomeVisible: (function(){ var e=document.getElementById('empty-home'); if(!e) return null; var cs=getComputedStyle(e); return cs.display !== 'none' && cs.visibility !== 'hidden'; })(),
        uploadTip: tip ? { class: tip.className, display: tipCs.display, opacity: tipCs.opacity, text: (tip.textContent||'').replace(/\\s+/g,' ').trim().slice(0,80) } : null,
        tipSeenFlag: (function(){ try { return localStorage.getItem('mineradio-upload-tip-seen'); } catch(e){ return 'err'; } })(),
        tipState: {
          attempts: (typeof uploadTipAttempts !== 'undefined') ? uploadTipAttempts : 'n/a',
          loginGuideAnimating: (typeof loginGuideAnimating !== 'undefined') ? !!loginGuideAnimating : 'n/a',
          immersiveMode: (typeof immersiveMode !== 'undefined') ? !!immersiveMode : 'n/a',
          diyPlayerMode: (typeof diyPlayerMode !== 'undefined') ? !!diyPlayerMode : 'n/a',
          loginModalShown: (function(){ var m=document.getElementById('login-modal'); return !!(m && m.classList.contains('show')); })()
        },
        tileRowExists: !!document.getElementById('home-tile-row'),
        homeImportBtnGone: !document.querySelector('.home-import-btn'),
        importBtn: info('#pl-pane .queue-toolbar button[onclick="openHomeLocalImport()"]'),
        windowSize: { w: innerWidth, h: innerHeight }
      };
    })()`);

    check('默认不是简约模式（导入按钮本该可见）', first.simpleMode === false, 'body.class=' + String(first.bodyClass).slice(0, 120));
    check('#upload-actions 在首屏可见', !!(first.uploadActions && first.uploadActions.exists && first.uploadActions.inViewport && first.uploadActions.display !== 'none'),
      JSON.stringify(first.uploadActions));
    check('#upload-btn 只有图标没有文字标签', !!(first.uploadBtn && first.uploadBtn.exists && first.uploadBtn.text === ''), 'title=' + (first.uploadBtn && first.uploadBtn.title));
    check('歌单面板里有「导入音乐」按钮（首页不再放）', !!(first.importBtn && first.importBtn.exists && /导入音乐/.test(first.importBtn.text)), JSON.stringify(first.importBtn));
    check('首页不再有独立导入按钮', first.homeImportBtnGone === true, 'home-import-btn 已移除=' + first.homeImportBtnGone);
    /* 旧版发现区卡片行（#home-tile-row）在现版首页 DOM 里已不存在，其「导入本地音乐」fallback 是死代码；
     * 入口改由上面的按钮承担，这里只记录现状，不作为判据。 */
    console.log('  发现区卡片行 #home-tile-row 存在：' + first.tileRowExists + '（旧 fallback 链，现版首页未渲染）');

    /* 一次性提示在进主界面 5.2s 后才弹，只停留 6.8s：必须按真实时序等，不能刚进来就判「没显示」 */
    let tipShown = false;
    for (let i = 0; i < 22; i++) {
      tipShown = await evalJs(ws, `(function(){ var t=document.getElementById('upload-tip'); return !!(t && t.classList.contains('show') && getComputedStyle(t).opacity !== '0'); })()`);
      if (tipShown) break;
      await delay(500);
    }
    check('一次性导入提示已显示（引导箭头）', !!tipShown);

    await shot(ws, '01-first-screen.png');
    console.log('  首屏：窗口 ' + first.windowSize.w + 'x' + first.windowSize.h + '，卡片=' + JSON.stringify(first.homeTiles));

    /* 重启路径（PROBE_RESTART=1 + 复用同一 userdata）：曲库已有条目时，
     * 点首页「导入本地音乐」应直接排队起播，不再弹文件选择器。 */
    if (process.env.PROBE_RESTART === '1') {
      await evalJs(ws, `document.querySelector('#empty-home .home-import-btn').click(); true`);
      let restarted = null;
      for (let i = 0; i < 40; i++) {
        await delay(500);
        restarted = await evalJs(ws, `(function(){
          var a = document.querySelector('audio') || (typeof audio !== 'undefined' ? audio : null);
          return { queueLen: (typeof playQueue !== 'undefined' && playQueue && playQueue.length) || 0,
            src: a ? String(a.src || '').slice(0, 40) : null,
            currentTime: a ? Math.round(a.currentTime * 100) / 100 : null,
            duration: a ? (isFinite(a.duration) ? Math.round(a.duration * 100) / 100 : null) : null };
        })()`);
        if (restarted && restarted.currentTime > 0) break;
      }
      check('重启后点首页按钮 → 曲库直接起播', !!(restarted && restarted.queueLen > 0 && restarted.currentTime > 0), JSON.stringify(restarted));
      await shot(ws, '04-restart-play.png');
      const fails2 = checks.filter(c => !c.ok);
      fs.writeFileSync(path.join(OUT_DIR, 'result-restart.json'), JSON.stringify({ first, restarted, checks }, null, 2));
      console.log('\n' + (fails2.length ? fails2.length + ' 项失败' : '全部 ' + checks.length + ' 项通过'));
      process.exitCode = fails2.length ? 1 : 0;
      return;
    }

    // 4. 点顶栏导入按钮 → 面板应弹出
    await evalJs(ws, `document.getElementById('upload-btn').click(); true`);
    await delay(700);
    const panel = await evalJs(ws, `(function(){
      var p = document.getElementById('upload-panel');
      if (!p) return { exists:false };
      var cs = getComputedStyle(p);
      var r = p.getBoundingClientRect();
      var items = Array.prototype.map.call(p.querySelectorAll('.upload-choice'), function(b){
        return (b.textContent || '').replace(/\\s+/g,' ').trim();
      });
      return { exists:true, show: p.classList.contains('show'), display: cs.display, opacity: cs.opacity,
        w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top),
        inViewport: r.width>0 && r.height>0 && r.top>=0 && r.left>=0 && r.bottom<=innerHeight && r.right<=innerWidth,
        items: items };
    })()`);
    check('点导入按钮后面板弹出', !!(panel.exists && panel.show && panel.display !== 'none' && panel.inViewport), JSON.stringify(panel));
    check('面板三项动作齐全（封面/单曲/文件夹）', !!(panel.items && panel.items.length === 3), JSON.stringify(panel.items));
    await shot(ws, '02-upload-panel.png');

    // 5. 真选文件：直接给 #file-input 塞文件（等价用户选「单曲文件」）
    const doc = await send(ws, 'DOM.getDocument', { depth: -1 });
    const q = await send(ws, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
    check('#file-input 存在', !!(q && q.nodeId), 'nodeId=' + (q && q.nodeId));
    if (q && q.nodeId) {
      await send(ws, 'DOM.setFileInputFiles', { nodeId: q.nodeId, files: [SAMPLE] });
    }

    // 6. 等起播
    let playState = null;
    for (let i = 0; i < 40; i++) {
      await delay(500);
      playState = await evalJs(ws, `(function(){
        var a = document.querySelector('audio') || (typeof audio !== 'undefined' ? audio : null);
        return {
          queueLen: (typeof playQueue !== 'undefined' && playQueue && playQueue.length) || 0,
          currentIdx: (typeof currentIdx !== 'undefined') ? currentIdx : null,
          queueFirst: (typeof playQueue !== 'undefined' && playQueue && playQueue[0]) ? { name: playQueue[0].name, type: playQueue[0].type, provider: playQueue[0].provider || '' } : null,
          src: a ? String(a.src || '').slice(0, 80) : null,
          paused: a ? a.paused : null,
          currentTime: a ? Math.round(a.currentTime * 100) / 100 : null,
          duration: a ? (isFinite(a.duration) ? Math.round(a.duration * 100) / 100 : null) : null,
          readyState: a ? a.readyState : null,
          toast: (function(){ var t=document.getElementById('toast'); return t ? (t.textContent||'').replace(/\\s+/g,' ').trim().slice(0,60) : null; })()
        };
      })()`);
      /* 只有 currentTime 真的前进才算起播成功；paused=false 只代表 play() 被调用过 */
      if (playState && playState.currentTime > 0) break;
    }
    check('导入后队列里有这首歌', !!(playState && playState.queueLen > 0), JSON.stringify(playState && playState.queueFirst));
    check('audio 真的在播本地曲（currentTime 前进）', !!(playState && playState.currentTime > 0), 'src=' + (playState && playState.src) + ' t=' + (playState && playState.currentTime) + '/' + (playState && playState.duration) + ' paused=' + (playState && playState.paused));
    if (consoleErrors.length) console.log('  控制台错误：' + JSON.stringify(consoleErrors.slice(0, 5)));

    // 7. 持久化曲库（listTracks 返回 { ok, count, tracks }）
    const lib = await evalJs(ws, `(async function(){
      try {
        if (!window.desktopWindow || typeof window.desktopWindow.listLocalMusicLibrary !== 'function') return { err: 'bridge-missing' };
        var r = await window.desktopWindow.listLocalMusicLibrary();
        if (r && Array.isArray(r.tracks)) return { count: r.tracks.length, ok: r.ok, first: r.tracks[0] ? { title: r.tracks[0].title, artist: r.tracks[0].artist } : null, error: r.error || '' };
        if (Array.isArray(r)) return { count: r.length, raw: true };
        return { err: 'unexpected-shape', keys: r && Object.keys(r) };
      } catch (e) { return { err: String(e && e.message || e) }; }
    })()`);
    check('导入写入持久化曲库（重启后仍在）', !!(lib && lib.count > 0), JSON.stringify(lib));

    await shot(ws, '03-after-import.png');

    // 汇总
    const fails = checks.filter(c => !c.ok);
    fs.writeFileSync(path.join(OUT_DIR, 'result.json'), JSON.stringify({ first, panel, playState, lib, checks }, null, 2));
    console.log('\n' + (fails.length ? fails.length + ' 项失败' : '全部 ' + checks.length + ' 项通过'));
    process.exitCode = fails.length ? 1 : 0;
  } finally {
    try { if (ws) ws.close(); } catch (_) {}
    try { child.kill(); } catch (_) {}
  }
}

main().catch(e => { console.error('探针失败：' + (e && e.stack || e)); process.exitCode = 1; });
