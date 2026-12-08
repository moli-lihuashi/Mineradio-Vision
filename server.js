'use strict';

// ====================================================================
//  Mineradio Local — 本地音乐服务
//  · 只提供本地曲库、节拍缓存、Cuefield 与桌宠相关的本地接口
//  · 静态资源 + token 门禁 + 启动模块批量接口
//  · 不包含任何在线音乐服务、账号或第三方音源接口
// ====================================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const APP_ROOT = __dirname;

let API_TOKEN = String(process.env.MINERADIO_API_TOKEN || '').trim();
let API_TOKEN_AUTO = false;
function ensureApiToken() {
  if (!API_TOKEN) {
    API_TOKEN = crypto.randomBytes(32).toString('hex');
    API_TOKEN_AUTO = true;
  }
}
ensureApiToken();

let APP_PACKAGE = { name: 'mineradio-local', productName: 'Mineradio Local', version: '4.0.0' };
try {
  APP_PACKAGE = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
} catch (_) {}
const APP_VERSION = process.env.MINERADIO_VERSION || APP_PACKAGE.version || '4.0.0';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CUEFIELD_FEEDBACK_FILE = process.env.CUEFIELD_FEEDBACK_FILE || path.join(APP_ROOT, 'data', 'cuefield-feedback.jsonl');
const BEATMAP_CACHE_DIR = process.env.MINERADIO_BEAT_CACHE_DIR || path.join(os.homedir(), '.mineradio', 'beatmaps');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function responseSettled(res) {
  if (!res) return true;
  return !!(res.writableEnded || res.headersSent || res.destroyed);
}

function staticCacheControlForPath(filePath) {
  const rel = String(filePath || '').replace(/\\/g, '/');
  if (/\/index\.html$/i.test(rel)) return 'no-store, no-cache, must-revalidate';
  if (/\.html?$/i.test(rel)) return 'no-cache';
  if (/\/(js\/modules|vendor|css|fonts|assets|folia-mods)\//i.test(rel) ||
      /\.(?:m?js|css|woff2?|ttf|otf|png|jpe?g|gif|webp|svg|ico|mp4|webm|json)$/i.test(rel)) {
    return 'no-cache';
  }
  return 'public, max-age=300';
}

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  fs.stat(filePath, (statErr, st) => {
    if (responseSettled(res)) return;
    if (statErr || !st || !st.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
    const etag = 'W/"' + st.size + '-' + Number(st.mtimeMs || st.mtime.getTime()) + '"';
    const inm = res.req && res.req.headers && res.req.headers['if-none-match'];
    if (inm && inm === etag) {
      res.writeHead(304, {
        'ETag': etag,
        'Cache-Control': staticCacheControlForPath(filePath),
      });
      res.end();
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (responseSettled(res)) return;
      if (err) { res.writeHead(404); res.end('Not Found'); return; }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': staticCacheControlForPath(filePath),
        'ETag': etag,
      });
      res.end(data);
    });
  });
}

function readSettingsSnapshotForInject() {
  const file = process.env.MINERADIO_SETTINGS_SNAPSHOT_FILE;
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || !parsed.values || typeof parsed.values !== 'object') return null;
    return parsed.values;
  } catch (_) {
    return null;
  }
}

function serveIndexHtml(res, filePath) {
  fs.readFile(filePath, 'utf8', (err, html) => {
    if (responseSettled(res)) return;
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    let inject = '<script>window.__MINERADIO_API_TOKEN__=' + JSON.stringify(API_TOKEN) + ';</script>';
    const snapshot = readSettingsSnapshotForInject();
    if (snapshot) {
      inject += '<script>window.__MINERADIO_SETTINGS_SNAPSHOT__=' + JSON.stringify(snapshot) + ';</script>';
    }
    const out = html.includes('<head>')
      ? html.replace('<head>', '<head>' + inject)
      : (html.includes('</head>') ? html.replace('</head>', inject + '</head>') : inject + html);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(out);
  });
}

function sendJSON(res, data, status) {
  if (responseSettled(res)) return;
  res.writeHead(status || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
  });
  res.end(JSON.stringify(data));
}

function readRequestBody(req, maxBytes) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 8 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        const err = new Error('BODY_TOO_LARGE');
        err.statusCode = 413;
        finish(() => reject(err));
        try { req.resume(); } catch (_) {}
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      if (settled) return;
      finish(() => {
        if (!chunks.length) { resolve({}); return; }
        const raw = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(raw)); }
        catch (_) {
          const params = new URLSearchParams(raw);
          const out = {};
          params.forEach((v, k) => { out[k] = v; });
          resolve(out);
        }
      });
    });
    req.on('error', (err) => finish(() => reject(err || new Error('BODY_READ_FAILED'))));
  });
}

function tokenEqualsConstantTime(a, b) {
  const bufA = Buffer.from(String(a == null ? '' : a), 'utf8');
  const bufB = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  try { return crypto.timingSafeEqual(bufA, bufB); } catch (_) { return false; }
}

function assertApiAuth(req, pathname, searchParams) {
  if (!String(pathname || '').startsWith('/api/')) return true;
  const headerToken = String(req.headers['x-mineradio-token'] || '').trim();
  let queryToken = '';
  const queryAllowed = pathname === '/api/pets/local/asset';
  if (queryAllowed && searchParams) {
    queryToken = String(searchParams.get('token') || searchParams.get('t') || '').trim();
  }
  const token = headerToken || queryToken;
  if (!token || !API_TOKEN) return false;
  return tokenEqualsConstantTime(token, API_TOKEN);
}

async function requestJson(target, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(target, Object.assign({}, options || {}, { signal: controller.signal }));
    if (!resp.ok) throw new Error('HTTP_' + resp.status);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

const beatmapCache = require('./server/lib/beatmap-cache')({ cacheDir: BEATMAP_CACHE_DIR });
const { beatCacheRootInfo, readBeatMapCache, writeBeatMapCache } = beatmapCache;
const { appendCuefieldFeedback, readCuefieldFeedbackStats } = require('./cuefield/feedback-log');
const { planCuefieldTransitionFromCache } = require('./cuefield/mineradio-bridge');
const weather = require('./server/lib/weather')({
  UA,
  requestJson,
  handleSearch: null,
  handleSongUrl: null,
  playlistDetail: null,
  playlistTrackAll: null,
  mapSongRecord: null,
  getUserCookie: () => '',
});

const routeCtx = {
  APP_PACKAGE,
  APP_VERSION,
  CUEFIELD_FEEDBACK_FILE,
  sendJSON,
  readRequestBody,
  beatCacheRootInfo,
  readBeatMapCache,
  writeBeatMapCache,
  planCuefieldTransitionFromCache,
  readCuefieldFeedbackStats,
  appendCuefieldFeedback,
  fetchIpWeatherLocation: weather.fetchIpWeatherLocation,
  fetchOpenMeteoWeather: weather.fetchOpenMeteoWeather,
};

const routeMatchers = [
  require('./server/routes/local')(routeCtx),
  require('./server/routes/pets')(routeCtx),
];

const createHttpServer = require('./server/lib/http-server');
const { server, startHttpServer } = createHttpServer({
  http,
  PORT,
  HOST,
  appRoot: APP_ROOT,
  routeCtx,
  routeMatchers,
  sendJSON,
  assertApiAuth,
  serveStatic,
  serveIndexHtml,
  getUserCookie: () => null,
  getApiToken: () => API_TOKEN,
  getApiTokenAuto: () => API_TOKEN_AUTO,
  nativeDjAvailable: false,
});

if (require.main === module) {
  startHttpServer();
}

process.on('unhandledRejection', (err) => {
  console.error('[Server] unhandled rejection:', (err && (err.stack || err.message)) || err);
});

module.exports = server;
module.exports.startHttpServer = startHttpServer;
module.exports.getApiToken = () => API_TOKEN;
module.exports.PORT = PORT;
module.exports.HOST = HOST;
