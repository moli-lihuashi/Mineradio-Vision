'use strict';

// ====================================================================
//  本地模式接口
//   · /api/app/version
//   · /api/login/status        （本地模式恒为已就绪，不再有账号体系）
//   · /api/update/*            （项目已暂停更新，全部关闭）
//   · /api/beatmap/cache*
//   · /api/cuefield/*
//   · /api/weather/*
// ====================================================================

module.exports = function register(ctx) {
  const {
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
    fetchIpWeatherLocation,
    fetchOpenMeteoWeather,
  } = ctx;

  let cuefieldNextBridge = null;
  function loadCuefieldNextBridge() {
    if (!cuefieldNextBridge) cuefieldNextBridge = require('../../cuefield-next/mineradio-bridge');
    return cuefieldNextBridge;
  }

  async function cuefieldCacheLookup(fromKey, toKey) {
    const read = (key) => Promise.resolve()
      .then(() => readBeatMapCache(key))
      .catch(() => null);
    const [fromEntry, toEntry] = await Promise.all([read(fromKey), read(toKey)]);
    const table = new Map();
    if (fromEntry && fromEntry.map) table.set(String(fromKey), fromEntry);
    if (toEntry && toEntry.map) table.set(String(toKey), toEntry);
    return (key) => table.get(String(key)) || null;
  }

  const PAUSED_NOTICE = '由于不可抗力因素，本项目已无限期暂停更新。当前版本仅保留本地音乐与视觉功能，供学习与个人使用。';

  return async function (req, res, url, pn) {
    if (pn === '/api/app/version') {
      sendJSON(res, {
        name: APP_PACKAGE.name || 'mineradio-local',
        productName: APP_PACKAGE.productName || 'Mineradio Local',
        version: APP_VERSION,
        localOnly: true,
        update: {
          provider: 'none',
          configured: false,
          disabled: true,
          paused: true,
          notice: PAUSED_NOTICE,
        },
      });
      return;
    }

    if (pn === '/api/login/status') {
      sendJSON(res, {
        ok: true,
        localOnly: true,
        loggedIn: true,
        nickname: '本地曲库',
        userId: 'local',
        avatar: '',
        vipType: 0,
        vipLevel: 'none',
        isVip: false,
        isSvip: false,
        vipLabel: '本地模式',
      });
      return;
    }

    if (pn === '/api/update/latest') {
      sendJSON(res, {
        ok: true,
        configured: false,
        disabled: true,
        paused: true,
        hasUpdate: false,
        currentVersion: APP_VERSION,
        latestVersion: APP_VERSION,
        notes: [PAUSED_NOTICE],
      });
      return;
    }

    if (pn === '/api/update/download' || pn === '/api/update/patch' ||
        pn === '/api/update/download/status' || pn === '/api/update/patch/status') {
      sendJSON(res, {
        ok: false,
        disabled: true,
        paused: true,
        error: 'UPDATE_DISABLED',
        message: '本项目已暂停更新，不再提供更新下载。',
      }, 410);
      return;
    }

    if (pn === '/api/beatmap/cache/status') {
      const info = beatCacheRootInfo();
      sendJSON(res, {
        enabled: info.allowed && info.available,
        dir: info.dir,
        drive: info.drive,
        reason: !info.allowed ? 'C_DRIVE_DISABLED' : (!info.available ? 'TARGET_DRIVE_UNAVAILABLE' : ''),
        mode: info.allowed && info.available ? 'disk' : 'memory-only',
      });
      return;
    }

    if (pn === '/api/beatmap/cache') {
      if (req.method === 'GET') {
        const key = url.searchParams.get('key') || '';
        try {
          const entry = await readBeatMapCache(key);
          sendJSON(res, entry
            ? { ok: true, hit: true, key: entry.key || key, map: entry.map, meta: entry.meta || {}, savedAt: entry.savedAt || 0 }
            : { ok: true, hit: false, key });
        } catch (err) {
          const info = err.info || beatCacheRootInfo();
          sendJSON(res, {
            ok: false,
            hit: false,
            enabled: false,
            mode: 'memory-only',
            key,
            reason: err.code || 'BEAT_CACHE_READ_FAILED',
            dir: info.dir,
          });
        }
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await readRequestBody(req);
          sendJSON(res, await writeBeatMapCache(body));
        } catch (err) {
          const info = err.info || beatCacheRootInfo();
          sendJSON(res, {
            ok: false,
            enabled: false,
            mode: 'memory-only',
            reason: err.code || 'BEAT_CACHE_WRITE_FAILED',
            dir: info.dir,
          });
        }
        return;
      }

      sendJSON(res, { ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
      return;
    }

    // Cuefield 只读取本机节拍缓存，不接触任何账号、歌曲文件或播放地址。
    if (pn === '/api/cuefield/transition') {
      if (req.method !== 'POST') {
        sendJSON(res, { ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
        return;
      }
      try {
        const body = await readRequestBody(req);
        const engine = String(
          body.engine || (url && url.searchParams && url.searchParams.get('engine')) || 'v2'
        ).trim().toLowerCase();
        const readCache = await cuefieldCacheLookup(body.fromKey, body.toKey);
        const baseOpts = {
          fromKey: body.fromKey,
          toKey: body.toKey,
          fromLrc: body.fromLrc,
          toLrc: body.toLrc,
          exitBias: body.exitBias || 'late',
          maxEntryTime: Math.max(8, Math.min(32, Number(body.maxEntryTime) || 32)),
          readBeatMapCache: readCache,
        };
        let plan = null;
        let solvedBy = 'v1';
        let v2Fallback = null;
        if (engine === 'v2') {
          try {
            plan = loadCuefieldNextBridge().planCuefieldTransitionFromCache({
              ...baseOpts,
              minimumListenUntil: body.minimumListenUntil,
              recentRecipes: Array.isArray(body.recentRecipes) ? body.recentRecipes.slice(-2) : [],
              enableCleanBoundary: body.enableCleanBoundary === true,
              enableCadenceFallback: body.enableCadenceFallback === true,
              boundaryEvidence: body.boundaryEvidence,
              tailEvidence: body.tailEvidence,
              enableLiveEndCrossfadeFallback: body.enableLiveEndCrossfadeFallback === true,
            });
            solvedBy = 'v2';
          } catch (v2Err) {
            v2Fallback = String(v2Err && (v2Err.code || v2Err.message) || 'CUEFIELD_V2_FAILED');
            console.warn('[cuefield] v2 engine failed, falling back to v1:', v2Fallback);
            plan = null;
          }
        }
        if (!plan) plan = planCuefieldTransitionFromCache(baseOpts);
        if (plan && typeof plan === 'object' && !Array.isArray(plan)) {
          plan.engine = solvedBy;
          if (v2Fallback) plan.engineFallback = { requested: 'v2', actual: solvedBy, error: v2Fallback };
        }
        sendJSON(res, plan);
      } catch (err) {
        sendJSON(res, {
          ok: false,
          error: err && (err.code || 'CUEFIELD_TRANSITION_FAILED') || 'CUEFIELD_TRANSITION_FAILED',
        }, 200);
      }
      return;
    }

    if (pn === '/api/cuefield/feedback') {
      if (req.method === 'GET') {
        try {
          sendJSON(res, { ok: true, stats: readCuefieldFeedbackStats(CUEFIELD_FEEDBACK_FILE) });
        } catch (err) {
          sendJSON(res, { ok: false, error: 'CUEFIELD_FEEDBACK_READ_FAILED' }, 500);
        }
        return;
      }
      if (req.method === 'POST') {
        try {
          const body = await readRequestBody(req);
          const record = appendCuefieldFeedback(CUEFIELD_FEEDBACK_FILE, body);
          sendJSON(res, { ok: true, record });
        } catch (err) {
          sendJSON(res, { ok: false, error: err.code || 'CUEFIELD_FEEDBACK_SAVE_FAILED' }, 400);
        }
        return;
      }
      sendJSON(res, { ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
      return;
    }

    if (pn === '/api/weather/ip-location') {
      try {
        sendJSON(res, { ok: true, location: await fetchIpWeatherLocation() });
      } catch (err) {
        console.warn('[WeatherIpLocation]', err && err.message || err);
        sendJSON(res, { ok: false, error: 'IP_LOCATION_FAILED', location: null });
      }
      return;
    }

    if (pn === '/api/weather/current') {
      try {
        const data = await fetchOpenMeteoWeather({
          city: url.searchParams.get('city') || url.searchParams.get('q') || '',
          lat: url.searchParams.get('lat'),
          lon: url.searchParams.get('lon'),
          timezone: url.searchParams.get('timezone') || '',
        });
        sendJSON(res, { ok: true, weather: data });
      } catch (err) {
        console.warn('[WeatherCurrent]', err && err.message || err);
        sendJSON(res, { ok: false, error: 'WEATHER_UNAVAILABLE', weather: null });
      }
      return;
    }

    // 天气电台依赖在线曲库，本地版不再提供。
    if (pn === '/api/weather/radio') {
      sendJSON(res, {
        ok: false,
        paused: true,
        error: 'ONLINE_RADIO_DISABLED',
        weather: null,
        radio: { title: '本地模式', subtitle: '在线电台已关闭，请导入本地音乐。', seedQueries: [], songs: [] },
      });
      return;
    }
  };
};
