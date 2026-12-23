// assets/offline.js — downloads + local files (stage 3 of offline
// la.playa, oz Dec 11, 2026). spec:
// docs/offline-pwa-local-files-DESIGN.md §3-§5.
//
// two collections, both explicit, both on-device only:
// - downloads: library tracks saved for offline. bytes in Cache
//   Storage `laplaya-audio-v1` keyed by audio url (the service
//   worker serves them back with 206 ranges; shell updates never
//   wipe that cache), records in IndexedDB. the record is what
//   the /offline/ list renders; on load each record is reconciled
//   against the cache keys, so an os-evicted download reads
//   "missing — re-download", never silently available.
// - local files: picked/dropped from the device, bytes copied
//   into IndexedDB as blobs (one code path everywhere; safari
//   has no file system access api, and opfs support is newer and
//   patchier than idb blobs — spec §4.3). files NEVER upload;
//   only listen metadata leaves, as local:<hash> events through
//   the stage-1 outbox. ids are sha-256(name+size), so importing
//   the same file twice replaces instead of duplicating.
//
// storage honesty (§5): one shared pool, soft cap 2 gb default
// (settings / /offline/, localstorage player:storageCapBytes),
// enforced at download/import with the reason shown.
// navigator.storage.persist() is requested on the first download
// or import and the result is shown on /offline/. the browser
// may still evict under pressure — the lists show what is
// actually present, reconciled, not what was once saved.
//
// automatic cache (oz dec 22, 2026; spec
// ~/workspace/specs/player-audio-cache.md §3): a track listened to
// at least halfway earns a background copy in Cache Storage
// `laplaya-audio-auto-v1` + IndexedDB `autocache` records, so
// replays cost zero egress and play offline. separate cache from
// explicit downloads on purpose — eviction (lru by last played,
// own cap, default 500 mb) can never reach a saved track. the
// media stream is never teed; the copy is one background fetch
// after the play finishes (force-cache, so the just-streamed
// bytes answer from the http cache when the browser kept them).
//
// ui surfaces: this module renders /offline/ and /local/ (spa
// hooks __spaOffline/__spaLocal, auto-init on full load) and
// decorates track rows with a "saved" badge. download actions
// elsewhere (context menu, select bar, playlist, artist/album,
// full-screen player) live in assets/index-player.js and call
// PlayerOffline.download/downloadMany.
(function () {
  'use strict';
  if (typeof window !== 'undefined' && window.PlayerOffline) return;

  var AUDIO_CACHE = 'laplaya-audio-v1';
  var AUTO_CACHE = 'laplaya-audio-auto-v1';
  var DB_NAME = 'laplaya-device';
  var DB_VERSION = 2; // v2 adds the autocache store (dec 22, 2026)
  var DL_STORE = 'downloads';
  var LOCAL_STORE = 'local';
  var AUTO_STORE = 'autocache';
  var CAP_KEY = 'player:storageCapBytes';
  var DEFAULT_CAP = 2 * 1024 * 1024 * 1024; // 2 gb, spec §8.1
  var AUTO_CAP_KEY = 'player:autoCacheCapBytes';
  var DEFAULT_AUTO_CAP = 500 * 1024 * 1024; // ~90 average tracks
  var AUTO_MAX_TRACK = 25 * 1024 * 1024; // lectures stay explicit
  var AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga',
    'opus', 'caf', 'aiff', 'aif', 'amr', 'wma', 'webm', 'mp4'];

  // ---- pure helpers (unit-tested in tests/offline.test.js) --------
  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' b';
    var units = ['kb', 'mb', 'gb', 'tb'];
    var v = n;
    var i = -1;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10) +
      ' ' + units[i];
  }

  // ios files app reports empty file.type for audio — accept by
  // extension when type is empty (or generic), by type otherwise.
  // decode (duration probe at import) is the real validation.
  function acceptFile(name, type) {
    var ext = String(name || '').split('.').pop().toLowerCase();
    if (AUDIO_EXTS.indexOf(ext) >= 0) return true;
    if (type && type.indexOf('audio/') === 0) return true;
    return false;
  }

  // "artist - title.mp3" -> {artist, title}; else title = basename.
  function parseFilename(name) {
    var base = String(name || 'local file').replace(/\.[^.]+$/, '');
    var i = base.indexOf(' - ');
    if (i > 0) {
      return {
        artist: base.slice(0, i).trim(),
        title: base.slice(i + 3).trim() || base,
      };
    }
    return { artist: '', title: base };
  }

  // minimal id3v2 reader (TIT2/TPE1/TALB only) — no dependency for
  // three text frames. handles v2.2/v2.3/v2.4 frame sizes and the
  // four text encodings. returns {} when there is no tag.
  function parseId3(buf) {
    var out = {};
    try {
      var b = new Uint8Array(buf);
      if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) {
        return out; // no "ID3"
      }
      var major = b[3];
      var size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) |
        ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
      var end = Math.min(b.length, 10 + size);
      var pos = 10;
      var wanted = { TIT2: 'title', TPE1: 'artist', TALB: 'album',
                     TT2: 'title', TP1: 'artist', TAL: 'album' };
      while (pos + (major === 2 ? 6 : 10) <= end) {
        var id, frameSize, headerLen;
        if (major === 2) {
          id = String.fromCharCode(b[pos], b[pos + 1], b[pos + 2]);
          frameSize = (b[pos + 3] << 16) | (b[pos + 4] << 8) | b[pos + 5];
          headerLen = 6;
        } else {
          id = String.fromCharCode(b[pos], b[pos + 1], b[pos + 2], b[pos + 3]);
          if (major === 4) {
            frameSize = ((b[pos + 4] & 0x7f) << 21) |
              ((b[pos + 5] & 0x7f) << 14) | ((b[pos + 6] & 0x7f) << 7) |
              (b[pos + 7] & 0x7f);
          } else {
            frameSize = (b[pos + 4] << 24) | (b[pos + 5] << 16) |
              (b[pos + 6] << 8) | b[pos + 7];
          }
          headerLen = 10;
        }
        if (!/^[A-Z0-9]+$/.test(id) || frameSize <= 0) break;
        var start = pos + headerLen;
        if (wanted[id] && start < end) {
          var text = decodeId3Text(b.subarray(start,
            Math.min(end, start + frameSize)));
          if (text) out[wanted[id]] = text;
        }
        pos = start + frameSize;
      }
    } catch (e) { /* a broken tag is not a broken file */ }
    return out;
  }

  function decodeId3Text(bytes) {
    if (!bytes.length) return '';
    var enc = bytes[0];
    var body = bytes.subarray(1);
    var text = '';
    try {
      if (enc === 3) text = new TextDecoder('utf-8').decode(body);
      else if (enc === 1) text = new TextDecoder('utf-16').decode(body);
      else if (enc === 2) text = new TextDecoder('utf-16be').decode(body);
      else text = new TextDecoder('iso-8859-1').decode(body);
    } catch (e) {
      text = '';
      for (var i = 0; i < body.length; i++) {
        if (body[i]) text += String.fromCharCode(body[i]);
      }
    }
    return text.replace(/\0.*$/, '').trim();
  }

  // reconcile download records against cache keys: present =
  // bytes actually in laplaya-audio-v1 right now.
  function reconcile(records, cacheUrls) {
    var have = {};
    (cacheUrls || []).forEach(function (u) { have[u] = true; });
    return (records || []).map(function (r) {
      var copy = {};
      for (var k in r) copy[k] = r[k];
      copy.present = !!have[r.audio_url];
      return copy;
    });
  }

  function capAllows(usedBytes, addBytes, cap) {
    return usedBytes + addBytes <= cap;
  }

  // ---- automatic cache: pure decisions (unit-tested) -------------
  // qualify: listened at least half the track and at least the
  // play-count threshold (30s, or the whole track when shorter).
  // unknown duration: a full minute of real listening.
  function shouldAutoCache(listenedSec, durationMs) {
    var listened = Number(listenedSec) || 0;
    var durSec = (Number(durationMs) || 0) / 1000;
    if (durSec > 0) {
      return listened >= Math.min(30, durSec) &&
        listened >= durSec / 2;
    }
    return listened >= 60;
  }

  // data-saver / 2g-class connections pause auto-caching; a
  // platform with no network information (ios safari) allows it.
  function connectionAllowsAuto(conn) {
    if (!conn) return true;
    if (conn.saveData) return false;
    var t = conn.effectiveType || '';
    return t !== 'slow-2g' && t !== '2g';
  }

  // lru eviction plan: ids to drop (least-recently-played first,
  // cached_at breaks ties) so used + incoming fits cap. returns
  // null when the incoming track alone exceeds the cap (or the
  // cap is off) — cache nothing, evict nothing.
  function planEviction(records, incomingBytes, cap, protectId) {
    if (!(cap > 0) || incomingBytes > cap) return null;
    var used = 0;
    (records || []).forEach(function (r) {
      if (r.id !== protectId) used += r.bytes || 0;
    });
    var evict = [];
    if (used + incomingBytes <= cap) return evict;
    var sorted = (records || []).filter(function (r) {
      return r.id !== protectId;
    }).sort(function (a, b) {
      var ka = a.last_played_at || a.cached_at || '';
      var kb = b.last_played_at || b.cached_at || '';
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    for (var i = 0; i < sorted.length &&
         used + incomingBytes > cap; i++) {
      evict.push(sorted[i].id);
      used -= sorted[i].bytes || 0;
    }
    return used + incomingBytes <= cap ? evict : null;
  }

  var pure = {
    formatBytes: formatBytes,
    acceptFile: acceptFile,
    parseFilename: parseFilename,
    parseId3: parseId3,
    reconcile: reconcile,
    capAllows: capAllows,
    shouldAutoCache: shouldAutoCache,
    connectionAllowsAuto: connectionAllowsAuto,
    planEviction: planEviction,
    DEFAULT_AUTO_CAP: DEFAULT_AUTO_CAP,
    AUTO_MAX_TRACK: AUTO_MAX_TRACK,
    AUDIO_EXTS: AUDIO_EXTS,
    DEFAULT_CAP: DEFAULT_CAP,
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = pure;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }

  // ---- indexeddb ---------------------------------------------------
  var dbPromise = null;
  function openDb() {
    if (!window.indexedDB) return Promise.reject(new Error('no indexeddb'));
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req = window.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains(DL_STORE)) {
            db.createObjectStore(DL_STORE, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(LOCAL_STORE)) {
            db.createObjectStore(LOCAL_STORE, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(AUTO_STORE)) {
            db.createObjectStore(AUTO_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      }).catch(function (e) { dbPromise = null; throw e; });
    }
    return dbPromise;
  }

  function tx(storeName, mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(storeName, mode);
        var store = t.objectStore(storeName);
        var req;
        try { req = fn(store); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(req && req.result); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  function idbAll(storeName) {
    return tx(storeName, 'readonly', function (s) { return s.getAll(); })
      .then(function (rows) { return rows || []; });
  }
  function idbPut(storeName, rec) {
    return tx(storeName, 'readwrite', function (s) { return s.put(rec); });
  }
  function idbDelete(storeName, id) {
    return tx(storeName, 'readwrite', function (s) { return s.delete(id); });
  }
  function idbClear(storeName) {
    return tx(storeName, 'readwrite', function (s) { return s.clear(); });
  }

  // ---- state ---------------------------------------------------------
  var downloadedPresent = {}; // id -> true, reconciled against cache
  var downloadRecords = {};   // id -> record (present or missing)
  var localRecords = {};      // id -> record (blob included)
  var autoPresent = {};       // id -> true, reconciled against cache
  var autoRecords = {};       // id -> record (present only)
  var objectUrls = {};        // local id -> blob url, this session
  var persistResult = null;   // null unknown, true/false after ask

  function toast(msg) {
    if (window.__playerToast) { window.__playerToast(msg); return; }
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    setTimeout(function () { el.hidden = true; }, 2500);
  }

  function changed() {
    try {
      document.dispatchEvent(new CustomEvent('laplaya-offline-changed'));
    } catch (e) {}
    decorateRows(document);
  }

  function capBytes() {
    try {
      var v = Number(window.localStorage.getItem(CAP_KEY));
      if (v > 0) return v;
    } catch (e) {}
    return DEFAULT_CAP;
  }
  function setCapBytes(n) {
    try { window.localStorage.setItem(CAP_KEY, String(Math.round(n))); }
    catch (e) {}
  }

  function autoCapBytes() {
    try {
      var v = window.localStorage.getItem(AUTO_CAP_KEY);
      if (v !== null && v !== undefined && v !== '') {
        var n = Number(v);
        if (n >= 0) return n; // 0 = off, a real choice
      }
    } catch (e) {}
    return DEFAULT_AUTO_CAP;
  }
  function setAutoCapBytes(n) {
    try {
      window.localStorage.setItem(AUTO_CAP_KEY,
        String(Math.round(Math.max(0, n))));
    } catch (e) {}
  }

  function usageBytes() {
    var total = 0;
    Object.keys(downloadRecords).forEach(function (id) {
      if (downloadedPresent[id]) total += downloadRecords[id].bytes || 0;
    });
    Object.keys(localRecords).forEach(function (id) {
      total += localRecords[id].size || 0;
    });
    return total;
  }

  function requestPersist() {
    if (persistResult !== null) return Promise.resolve(persistResult);
    if (!navigator.storage || !navigator.storage.persist) {
      persistResult = false;
      return Promise.resolve(false);
    }
    return navigator.storage.persisted().then(function (already) {
      if (already) { persistResult = true; return true; }
      return navigator.storage.persist().then(function (granted) {
        persistResult = !!granted;
        return persistResult;
      });
    }).catch(function () { persistResult = false; return false; });
  }

  function cacheUrls(name) {
    if (!window.caches) return Promise.resolve([]);
    return caches.open(name).then(function (c) { return c.keys(); })
      .then(function (reqs) {
        return reqs.map(function (r) { return r.url; });
      }).catch(function () { return []; });
  }

  function refreshState() {
    var dl = idbAll(DL_STORE).catch(function () { return []; });
    var loc = idbAll(LOCAL_STORE).catch(function () { return []; });
    var auto = idbAll(AUTO_STORE).catch(function () { return []; });
    return Promise.all([dl, loc, cacheUrls(AUDIO_CACHE), auto,
      cacheUrls(AUTO_CACHE)]).then(function (parts) {
      downloadRecords = {};
      downloadedPresent = {};
      reconcile(parts[0], parts[2]).forEach(function (r) {
        downloadRecords[r.id] = r;
        if (r.present) downloadedPresent[r.id] = true;
      });
      localRecords = {};
      parts[1].forEach(function (r) { localRecords[r.id] = r; });
      // cached records whose bytes the os evicted reconcile away
      // entirely — cached is a convenience, not a promise, so no
      // "missing" state; the next qualifying play re-caches.
      autoRecords = {};
      autoPresent = {};
      reconcile(parts[3], parts[4]).forEach(function (r) {
        if (!r.present) {
          idbDelete(AUTO_STORE, r.id).catch(function () {});
          return;
        }
        autoRecords[r.id] = r;
        autoPresent[r.id] = true;
      });
      return true;
    });
  }
  var ready = refreshState().then(function () {
    decorateRows(document);
    return true;
  }).catch(function () { return false; });

  // ---- downloads ------------------------------------------------------
  var downloadQueue = Promise.resolve();

  function fetchWithProgress(url, onProgress) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('download failed: ' + res.status);
      var total = Number(res.headers.get('content-length')) || 0;
      var type = res.headers.get('content-type') || 'audio/mpeg';
      if (!res.body || !res.body.getReader) {
        return res.blob().then(function (blob) {
          if (onProgress) onProgress(blob.size, total || blob.size);
          return { blob: blob, type: type, total: total };
        });
      }
      var reader = res.body.getReader();
      var chunks = [];
      var received = 0;
      function pump() {
        return reader.read().then(function (part) {
          if (part.done) {
            return {
              blob: new Blob(chunks, { type: type }),
              type: type, total: total,
            };
          }
          chunks.push(part.value);
          received += part.value.length;
          if (onProgress) onProgress(received, total);
          return pump();
        });
      }
      return pump();
    });
  }

  function downloadOne(track, onProgress) {
    if (!track || !track.id || !track.audioUrl) {
      return Promise.reject(new Error('nothing to download'));
    }
    if (downloadedPresent[track.id]) {
      return Promise.resolve({ id: track.id, already: true });
    }
    if (!window.caches) {
      return Promise.reject(new Error(
        'this browser has no cache storage — downloads need it'));
    }
    return requestPersist().then(function () {
      return fetchWithProgress(track.audioUrl, function (got, total) {
        if (total && !capAllows(usageBytes(), total, capBytes())) {
          throw new Error('over the ' + formatBytes(capBytes()) +
            ' storage cap — remove something or raise it in settings');
        }
        if (onProgress) onProgress(got, total);
      });
    }).then(function (got) {
      if (!capAllows(usageBytes(), got.blob.size, capBytes())) {
        throw new Error('over the ' + formatBytes(capBytes()) +
          ' storage cap — remove something or raise it in settings');
      }
      return caches.open(AUDIO_CACHE).then(function (cache) {
        return cache.put(track.audioUrl, new Response(got.blob, {
          headers: {
            'Content-Type': got.type,
            'Content-Length': String(got.blob.size),
            'Accept-Ranges': 'bytes',
          },
        })).then(function () {
          // cover rides along into the same stable cache (best
          // effort — a missing cover never fails the download).
          if (!track.cover) return null;
          return fetch(track.cover).then(function (res) {
            if (res.ok) return cache.put(track.cover, res);
            return null;
          }).catch(function () { return null; });
        });
      }).then(function () {
        var rec = {
          id: track.id,
          title: track.title || track.id,
          artist: track.artist || '',
          album: track.album || '',
          cover: track.cover || '',
          audio_url: track.audioUrl,
          source: track.source || '',
          duration_ms: track.durationMs || 0,
          bytes: got.blob.size,
          downloaded_at: new Date().toISOString(),
        };
        return idbPut(DL_STORE, rec).then(function () {
          rec.present = true;
          downloadRecords[rec.id] = rec;
          downloadedPresent[rec.id] = true;
          // promoted: the automatic copy goes, one copy on device.
          return removeAuto(rec.id).then(function () {
            changed();
            return { id: rec.id, bytes: rec.bytes };
          });
        });
      });
    }).catch(function (err) {
      // no partial entries: bytes without a record would be
      // invisible weight; a record without bytes reads "missing".
      if (window.caches) {
        caches.open(AUDIO_CACHE).then(function (cache) {
          return cache.delete(track.audioUrl);
        }).catch(function () {});
      }
      throw err;
    });
  }

  // sequential: one track at a time, progress per track. a failure
  // stops the batch with the error; finished tracks stay saved.
  function downloadMany(tracks, onProgress) {
    var list = (tracks || []).filter(function (t) {
      return t && t.id && t.audioUrl &&
        String(t.id).indexOf('local:') !== 0;
    });
    var done = 0;
    var skipped = 0;
    var job = downloadQueue.then(function () {
      var chain = Promise.resolve();
      list.forEach(function (track, i) {
        chain = chain.then(function () {
          if (downloadedPresent[track.id]) { skipped++; return null; }
          if (onProgress) {
            onProgress({ index: i, total: list.length, track: track,
                         got: 0, bytes: 0 });
          }
          return downloadOne(track, function (got, bytes) {
            if (onProgress) {
              onProgress({ index: i, total: list.length, track: track,
                           got: got, bytes: bytes });
            }
          }).then(function () { done++; });
        });
      });
      return chain.then(function () {
        return { downloaded: done, skipped: skipped, total: list.length };
      });
    });
    downloadQueue = job.catch(function () {});
    return job;
  }

  function removeDownload(id) {
    var rec = downloadRecords[id];
    var dropCache = (rec && window.caches)
      ? caches.open(AUDIO_CACHE).then(function (cache) {
          var jobs = [cache.delete(rec.audio_url)];
          if (rec.cover) jobs.push(cache.delete(rec.cover));
          return Promise.all(jobs);
        }).catch(function () {})
      : Promise.resolve();
    return dropCache.then(function () {
      return idbDelete(DL_STORE, id).catch(function () {});
    }).then(function () {
      delete downloadRecords[id];
      delete downloadedPresent[id];
      changed();
    });
  }

  function removeAllDownloads() {
    var ids = Object.keys(downloadRecords);
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () { return removeDownload(id); });
    });
    return chain;
  }

  // ---- automatic cache --------------------------------------------------
  var autoQueue = Promise.resolve();
  var autoInFlight = {}; // id -> true, dedupe background fetches

  function autoUsageBytes() {
    var total = 0;
    Object.keys(autoRecords).forEach(function (id) {
      total += autoRecords[id].bytes || 0;
    });
    return total;
  }

  // room the auto pool may use: its own cap, shrunk by whatever
  // saved + local already hold of the overall storage cap.
  function autoRoomBytes() {
    var room = capBytes() - usageBytes();
    return Math.max(0, Math.min(autoCapBytes(), room));
  }

  function removeAuto(id) {
    var rec = autoRecords[id];
    var drop = (rec && window.caches)
      ? caches.open(AUTO_CACHE).then(function (cache) {
          return cache.delete(rec.audio_url);
        }).catch(function () {})
      : Promise.resolve();
    return drop.then(function () {
      return idbDelete(AUTO_STORE, id).catch(function () {});
    }).then(function () {
      delete autoRecords[id];
      delete autoPresent[id];
    });
  }

  function clearAutoCache() {
    var ids = Object.keys(autoRecords);
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () { return removeAuto(id); });
    });
    return chain.then(function () { changed(); });
  }

  // evict lru until the pool fits its current room (cap lowered,
  // saved downloads grew). incomingBytes 0 = just re-fit.
  function trimAutoCache(incomingBytes, protectId) {
    var records = Object.keys(autoRecords).map(function (id) {
      return autoRecords[id];
    });
    var plan = planEviction(records, incomingBytes || 0,
      autoRoomBytes(), protectId);
    if (!plan) return Promise.resolve(false);
    var chain = Promise.resolve();
    plan.forEach(function (id) {
      chain = chain.then(function () { return removeAuto(id); });
    });
    return chain.then(function () { return true; });
  }

  function fetchAutoCopy(url) {
    // force-cache: the just-streamed bytes answer from the http
    // cache when the browser kept them; otherwise one network
    // copy. abort past the per-track size cap — a lecture that
    // slipped the duration check still never lands.
    return fetch(url, { cache: 'force-cache' }).then(function (res) {
      if (!res.ok) throw new Error('cache fetch failed: ' + res.status);
      var total = Number(res.headers.get('content-length')) || 0;
      var type = res.headers.get('content-type') || 'audio/mpeg';
      if (total > AUTO_MAX_TRACK) {
        if (res.body && res.body.cancel) res.body.cancel();
        throw new Error('over auto-cache track size cap');
      }
      if (!res.body || !res.body.getReader) {
        return res.blob().then(function (blob) {
          if (blob.size > AUTO_MAX_TRACK) {
            throw new Error('over auto-cache track size cap');
          }
          return { blob: blob, type: type };
        });
      }
      var reader = res.body.getReader();
      var chunks = [];
      var received = 0;
      function pump() {
        return reader.read().then(function (part) {
          if (part.done) {
            return { blob: new Blob(chunks, { type: type }), type: type };
          }
          received += part.value.length;
          if (received > AUTO_MAX_TRACK) {
            return reader.cancel().then(function () {
              throw new Error('over auto-cache track size cap');
            });
          }
          chunks.push(part.value);
          return pump();
        });
      }
      return pump();
    });
  }

  function cacheTrackAuto(track) {
    if (autoInFlight[track.id] || autoPresent[track.id] ||
        downloadedPresent[track.id]) {
      return Promise.resolve(false);
    }
    autoInFlight[track.id] = true;
    var job = autoQueue.then(function () {
      if (autoPresent[track.id] || downloadedPresent[track.id] ||
          !(autoCapBytes() > 0)) return false;
      return fetchAutoCopy(track.audioUrl).then(function (got) {
        return trimAutoCache(got.blob.size, track.id)
          .then(function (fits) {
            if (!fits) return false;
            return caches.open(AUTO_CACHE).then(function (cache) {
              return cache.put(track.audioUrl,
                new Response(got.blob, {
                  headers: {
                    'Content-Type': got.type,
                    'Content-Length': String(got.blob.size),
                    'Accept-Ranges': 'bytes',
                  },
                }));
            }).then(function () {
              var now = new Date().toISOString();
              var rec = {
                id: track.id,
                title: track.title || track.id,
                artist: track.artist || '',
                album: track.album || '',
                cover: track.cover || '',
                audio_url: track.audioUrl,
                source: track.source || '',
                duration_ms: track.durationMs || 0,
                bytes: got.blob.size,
                cached_at: now,
                last_played_at: now,
                play_count: 1,
              };
              return idbPut(AUTO_STORE, rec).then(function () {
                autoRecords[rec.id] = rec;
                autoPresent[rec.id] = true;
                changed();
                return true;
              });
            });
          });
      });
    }).catch(function () {
      return false; // silent: next qualifying play retries
    }).then(function (done) {
      delete autoInFlight[track.id];
      return done;
    });
    autoQueue = job.catch(function () {});
    return job;
  }

  // called when a play finishes or switches away (index-player
  // finishTrack, track-page ended). refreshes lru for a cached
  // track; queues a background copy for a qualifying new one.
  function notePlayed(track, listenedSec) {
    if (!track || !track.id || !track.audioUrl || track.local) return;
    if (String(track.id).indexOf('local:') === 0) return;
    if (downloadedPresent[track.id]) return; // saved: pinned, done
    if (autoPresent[track.id]) {
      var rec = autoRecords[track.id];
      if (rec) {
        rec.last_played_at = new Date().toISOString();
        rec.play_count = (rec.play_count || 0) + 1;
        idbPut(AUTO_STORE, rec).catch(function () {});
      }
      return;
    }
    if (!window.caches || !(autoCapBytes() > 0)) return;
    if (!navigator.onLine) return;
    if (!connectionAllowsAuto(navigator.connection)) return;
    if (!shouldAutoCache(listenedSec, track.durationMs)) return;
    cacheTrackAuto(track);
  }

  // ---- local files ------------------------------------------------------
  function localIdFor(name, size) {
    var text = String(name) + ':' + String(size);
    if (window.crypto && crypto.subtle && crypto.subtle.digest) {
      return crypto.subtle.digest('SHA-256',
        new TextEncoder().encode(text)).then(function (hash) {
        var hex = '';
        new Uint8Array(hash).forEach(function (byte) {
          hex += ('0' + byte.toString(16)).slice(-2);
        });
        return 'local:' + hex.slice(0, 32);
      });
    }
    // no subtle crypto (insecure context): fnv-1a fallback, still
    // stable per name+size.
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < text.length; i++) {
      h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ text.charCodeAt(i), 0x85ebca6b) >>> 0;
    }
    return Promise.resolve('local:' +
      ('00000000' + h1.toString(16)).slice(-8) +
      ('00000000' + h2.toString(16)).slice(-8));
  }

  function probeDuration(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var audio = new Audio();
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; cleanup(); reject(new Error(
          'could not read it as audio here')); }
      }, 8000);
      function cleanup() {
        clearTimeout(timer);
        try { URL.revokeObjectURL(url); } catch (e) {}
      }
      audio.preload = 'metadata';
      audio.onloadedmetadata = function () {
        if (settled) return;
        settled = true;
        var ms = isFinite(audio.duration)
          ? Math.round(audio.duration * 1000) : 0;
        cleanup();
        resolve(ms);
      };
      audio.onerror = function () {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('this browser cannot play that format'));
      };
      audio.src = url;
    });
  }

  function importOne(file) {
    if (!acceptFile(file.name, file.type)) {
      return Promise.reject(new Error(
        '"' + file.name + '" does not look like an audio file'));
    }
    var existingBytes = 0;
    return localIdFor(file.name, file.size).then(function (id) {
      if (localRecords[id]) existingBytes = localRecords[id].size || 0;
      if (!capAllows(usageBytes() - existingBytes, file.size, capBytes())) {
        throw new Error('over the ' + formatBytes(capBytes()) +
          ' storage cap — remove something or raise it in settings');
      }
      var head = file.slice(0, 262144).arrayBuffer
        ? file.slice(0, 262144).arrayBuffer()
        : Promise.resolve(new ArrayBuffer(0));
      return Promise.all([
        head.then(parseId3).catch(function () { return {}; }),
        probeDuration(file),
      ]).then(function (parts) {
        var tags = parts[0];
        var fromName = parseFilename(file.name);
        var rec = {
          id: id,
          name: file.name,
          size: file.size,
          type: file.type || '',
          duration_ms: parts[1],
          title: tags.title || fromName.title,
          artist: tags.artist || fromName.artist,
          album: tags.album || '',
          added_at: new Date().toISOString(),
          blob: file,
        };
        return idbPut(LOCAL_STORE, rec).then(function () {
          localRecords[id] = rec;
          if (objectUrls[id]) {
            try { URL.revokeObjectURL(objectUrls[id]); } catch (e) {}
            delete objectUrls[id];
          }
          changed();
          return rec;
        });
      });
    });
  }

  function importFiles(files, onProgress) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return Promise.resolve({ imported: 0, errors: [] });
    return requestPersist().then(function () {
      var imported = 0;
      var errors = [];
      var chain = Promise.resolve();
      list.forEach(function (file, i) {
        chain = chain.then(function () {
          if (onProgress) onProgress(i, list.length, file);
          return importOne(file).then(function () { imported++; })
            .catch(function (err) {
              errors.push(file.name + ': ' +
                (err && err.message ? err.message : err));
            });
        });
      });
      return chain.then(function () {
        return { imported: imported, errors: errors };
      });
    });
  }

  function removeLocal(id) {
    return idbDelete(LOCAL_STORE, id).catch(function () {})
      .then(function () {
        delete localRecords[id];
        if (objectUrls[id]) {
          try { URL.revokeObjectURL(objectUrls[id]); } catch (e) {}
          delete objectUrls[id];
        }
        changed();
      });
  }

  function removeAllLocal() {
    var ids = Object.keys(localRecords);
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () { return removeLocal(id); });
    });
    return chain;
  }

  function localObjectUrl(rec) {
    if (!objectUrls[rec.id]) {
      objectUrls[rec.id] = URL.createObjectURL(rec.blob);
    }
    return objectUrls[rec.id];
  }

  // registry-shaped track for a local record (index-player shape).
  function localTrack(rec) {
    return {
      id: rec.id,
      title: rec.title,
      artist: rec.artist,
      album: rec.album || '',
      cover: '',
      durationMs: rec.duration_ms || 0,
      audioUrl: localObjectUrl(rec),
      href: '/local/',
      source: 'local',
      local: true,
    };
  }

  // ---- row decoration ---------------------------------------------------
  function decorateRows(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('a.t[data-id]').forEach(function (a) {
      var li = a.closest ? a.closest('li') : null;
      if (!li) return;
      var id = a.getAttribute('data-id');
      var badge = li.querySelector(':scope > .dl-badge');
      var kind = downloadedPresent[id] ? 'saved'
        : autoPresent[id] ? 'cached' : null;
      if (kind) {
        if (!badge) {
          badge = document.createElement('span');
          li.appendChild(badge);
        }
        var label = kind === 'saved' ? '↓ saved' : '↺ cached';
        if (badge.textContent !== label) {
          badge.className = 'dl-badge' +
            (kind === 'cached' ? ' cached' : '');
          badge.textContent = label;
          badge.title = kind === 'saved'
            ? 'saved for offline'
            : 'cached on this device — plays offline, ' +
              'clears out oldest-played first when space is needed';
        }
      } else if (badge) {
        badge.remove();
      }
    });
  }

  // ---- page rendering (/offline/ + /local/) ------------------------------
  function fmtDur(ms) {
    var s = Math.max(0, Math.floor((ms || 0) / 1000));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }

  function trackRow(t, opts) {
    opts = opts || {};
    var li = document.createElement('li');
    li.setAttribute('data-title',
      ((t.title || '') + ' ' + (t.artist || '')).toLowerCase());
    var a = document.createElement('a');
    a.className = 't has-artist';
    a.href = t.href || '#';
    a.setAttribute('data-id', t.id);
    a.setAttribute('data-url', t.audioUrl || t.audio_url || '');
    a.setAttribute('data-dur', String(t.durationMs || t.duration_ms || 0));
    a.setAttribute('data-artist', t.artist || '');
    a.setAttribute('data-source', t.source || '');
    if (t.album) a.setAttribute('data-album', t.album);
    if (t.cover) a.setAttribute('data-cover', t.cover);
    var title = document.createElement('span');
    title.className = 't-title';
    title.textContent = t.title;
    var art = document.createElement('span');
    art.className = 't-artist';
    art.textContent = t.artist || '';
    var src = document.createElement('span');
    src.className = 'src';
    src.textContent = opts.srcLabel || t.source || '';
    var dur = document.createElement('span');
    dur.className = 'dur';
    dur.textContent = '[' + fmtDur(t.durationMs || t.duration_ms) + ']';
    a.appendChild(title);
    a.appendChild(art);
    a.appendChild(src);
    a.appendChild(dur);
    li.appendChild(a);
    if (opts.meta) {
      var meta = document.createElement('span');
      meta.className = 'dl-meta';
      meta.textContent = opts.meta;
      li.appendChild(meta);
    }
    if (opts.onRemove) {
      var rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'dl-remove';
      rm.textContent = 'remove';
      rm.setAttribute('aria-label', 'remove ' + t.title);
      rm.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        opts.onRemove();
      });
      li.appendChild(rm);
    }
    return li;
  }

  function wireList(ul) {
    if (window.__playerRegisterRows) window.__playerRegisterRows(ul);
    if (window.__playerWireTrackList) window.__playerWireTrackList(ul);
    decorateRows(ul);
  }

  function meterText() {
    var dlBytes = 0, dlCount = 0, missing = 0;
    Object.keys(downloadRecords).forEach(function (id) {
      if (downloadedPresent[id]) {
        dlBytes += downloadRecords[id].bytes || 0;
        dlCount++;
      } else missing++;
    });
    var localBytes = 0;
    var localCount = Object.keys(localRecords).length;
    Object.keys(localRecords).forEach(function (id) {
      localBytes += localRecords[id].size || 0;
    });
    return {
      dlBytes: dlBytes, dlCount: dlCount, missing: missing,
      localBytes: localBytes, localCount: localCount,
      autoBytes: autoUsageBytes(),
      autoCount: Object.keys(autoRecords).length,
      autoCap: autoCapBytes(),
      used: dlBytes + localBytes, cap: capBytes(),
    };
  }

  function renderOfflinePage() {
    var list = document.getElementById('offline-list');
    if (!list) return;
    refreshState().then(function () {
      var m = meterText();
      var meter = document.getElementById('offline-meter');
      if (meter) {
        meter.textContent = formatBytes(m.used) + ' of ' +
          formatBytes(m.cap) + ' cap — ' + m.dlCount +
          ' downloaded (' + formatBytes(m.dlBytes) + '), ' +
          m.localCount + ' local (' + formatBytes(m.localBytes) + ')' +
          (m.missing ? ', ' + m.missing + ' missing (evicted)' : '');
      }
      var est = document.getElementById('offline-estimate');
      if (est && navigator.storage && navigator.storage.estimate) {
        navigator.storage.estimate().then(function (e) {
          est.textContent = 'browser reports ' +
            formatBytes(e.usage || 0) + ' used of ' +
            formatBytes(e.quota || 0) + ' available to this site' +
            (persistResult === true ? '; storage is persistent.'
              : persistResult === false
                ? '; persistent storage was not granted — the browser ' +
                  'may evict under pressure, and this list will say so.'
                : '.');
        }).catch(function () {});
      }
      var capSel = document.getElementById('offline-cap');
      if (capSel && !capSel.dataset.wired) {
        capSel.dataset.wired = '1';
        capSel.value = String(Math.round(capBytes() / (1024 * 1024 * 1024)));
        capSel.addEventListener('change', function () {
          setCapBytes(Number(capSel.value) * 1024 * 1024 * 1024);
          renderOfflinePage();
        });
      }
      var empty = document.getElementById('offline-empty');
      var records = Object.keys(downloadRecords).map(function (id) {
        return downloadRecords[id];
      }).sort(function (a, b) {
        return (a.downloaded_at || '') < (b.downloaded_at || '') ? 1 : -1;
      });
      list.innerHTML = '';
      if (empty) empty.hidden = records.length > 0;
      records.forEach(function (rec) {
        var present = !!downloadedPresent[rec.id];
        var li = trackRow({
          id: rec.id, title: rec.title, artist: rec.artist,
          album: rec.album, cover: rec.cover, source: rec.source,
          duration_ms: rec.duration_ms, audio_url: rec.audio_url,
          href: '/offline/',
        }, {
          meta: present ? formatBytes(rec.bytes)
            : 'missing — re-download',
          onRemove: function () {
            removeDownload(rec.id).then(renderOfflinePage);
          },
        });
        if (!present) {
          li.classList.add('dl-missing');
          var again = document.createElement('button');
          again.type = 'button';
          again.className = 'dl-remove';
          again.textContent = 're-download';
          again.addEventListener('click', function () {
            downloadMany([{
              id: rec.id, title: rec.title, artist: rec.artist,
              album: rec.album, cover: rec.cover, source: rec.source,
              durationMs: rec.duration_ms, audioUrl: rec.audio_url,
            }]).then(function () {
              toast('saved "' + rec.title + '" for offline');
              renderOfflinePage();
            }).catch(function (err) {
              toast(err && err.message ? err.message : 'download failed');
            });
          });
          li.appendChild(again);
        }
        list.appendChild(li);
      });
      wireList(list);
      // page like every other list (shared pager, index-player.js).
      if (window.__playerApplyPaging) window.__playerApplyPaging(list);
      renderCachedSection();
      var removeAll = document.getElementById('offline-remove-all');
      if (removeAll && !removeAll.dataset.wired) {
        removeAll.dataset.wired = '1';
        removeAll.addEventListener('click', function () {
          if (removeAll.getAttribute('data-armed')) {
            removeAll.removeAttribute('data-armed');
            removeAll.textContent = 'remove all downloads';
            removeAllDownloads().then(renderOfflinePage);
            return;
          }
          removeAll.setAttribute('data-armed', '1');
          removeAll.textContent = 'confirm remove all?';
          setTimeout(function () {
            removeAll.removeAttribute('data-armed');
            removeAll.textContent = 'remove all downloads';
          }, 5000);
        });
      }
    });
  }

  // cached-from-listening section of /offline/ (markup in
  // build.py; absent on old cached html — every lookup guarded).
  function renderCachedSection() {
    var list = document.getElementById('cached-list');
    if (!list) return;
    var m = meterText();
    var meter = document.getElementById('cached-meter');
    if (meter) {
      meter.textContent = m.autoCap > 0
        ? m.autoCount + ' cached (' + formatBytes(m.autoBytes) +
          ' of ' + formatBytes(m.autoCap) + ' cap)'
        : 'automatic caching is off (settings)';
    }
    var records = Object.keys(autoRecords).map(function (id) {
      return autoRecords[id];
    }).sort(function (a, b) {
      return (a.last_played_at || '') < (b.last_played_at || '')
        ? 1 : -1;
    });
    var empty = document.getElementById('cached-empty');
    if (empty) empty.hidden = records.length > 0;
    list.innerHTML = '';
    records.forEach(function (rec) {
      var li = trackRow({
        id: rec.id, title: rec.title, artist: rec.artist,
        album: rec.album, cover: rec.cover, source: rec.source,
        duration_ms: rec.duration_ms, audio_url: rec.audio_url,
        href: '/offline/',
      }, {
        meta: formatBytes(rec.bytes),
        onRemove: function () {
          removeAuto(rec.id).then(function () {
            changed();
            renderOfflinePage();
          });
        },
      });
      list.appendChild(li);
    });
    wireList(list);
    if (window.__playerApplyPaging) window.__playerApplyPaging(list);
    var clear = document.getElementById('cached-clear');
    if (clear && !clear.dataset.wired) {
      clear.dataset.wired = '1';
      clear.addEventListener('click', function () {
        if (clear.getAttribute('data-armed')) {
          clear.removeAttribute('data-armed');
          clear.textContent = 'clear cached tracks';
          clearAutoCache().then(renderOfflinePage);
          return;
        }
        clear.setAttribute('data-armed', '1');
        clear.textContent = 'confirm clear cached?';
        setTimeout(function () {
          clear.removeAttribute('data-armed');
          clear.textContent = 'clear cached tracks';
        }, 5000);
      });
    }
  }

  function renderLocalPage() {
    var list = document.getElementById('local-list');
    if (!list) return;
    refreshState().then(function () {
      var records = Object.keys(localRecords).map(function (id) {
        return localRecords[id];
      }).sort(function (a, b) {
        return (a.added_at || '') < (b.added_at || '') ? 1 : -1;
      });
      var empty = document.getElementById('local-empty');
      if (empty) empty.hidden = records.length > 0;
      var meter = document.getElementById('local-meter');
      if (meter) {
        var m = meterText();
        meter.textContent = m.localCount + ' local file' +
          (m.localCount === 1 ? '' : 's') + ' (' +
          formatBytes(m.localBytes) + ') — ' + formatBytes(m.used) +
          ' of ' + formatBytes(m.cap) + ' cap used in total.';
      }
      list.innerHTML = '';
      records.forEach(function (rec) {
        var li = trackRow(localTrack(rec), {
          srcLabel: 'local',
          meta: formatBytes(rec.size),
          onRemove: function () {
            removeLocal(rec.id).then(renderLocalPage);
          },
        });
        list.appendChild(li);
      });
      wireList(list);
      // page like every other list (shared pager, index-player.js).
      if (window.__playerApplyPaging) window.__playerApplyPaging(list);
    });
  }

  function handleImport(files) {
    var msg = document.getElementById('local-msg');
    if (msg) msg.textContent = 'importing…';
    return importFiles(files, function (i, total, file) {
      if (msg) {
        msg.textContent = 'importing ' + (i + 1) + '/' + total +
          ' — ' + file.name;
      }
    }).then(function (res) {
      if (msg) {
        msg.textContent = res.imported
          ? 'imported ' + res.imported + ' file' +
            (res.imported === 1 ? '' : 's') + '.'
          : 'nothing imported.';
        if (res.errors.length) {
          msg.textContent += ' ' + res.errors.join(' ');
        }
      }
      renderLocalPage();
      return res;
    });
  }

  function initLocalPage() {
    var input = document.getElementById('local-input');
    var drop = document.getElementById('local-drop');
    if (input && !input.dataset.wired) {
      input.dataset.wired = '1';
      input.addEventListener('change', function () {
        if (input.files && input.files.length) {
          handleImport(input.files);
          input.value = '';
        }
      });
    }
    if (drop && !drop.dataset.wired) {
      drop.dataset.wired = '1';
      ['dragenter', 'dragover'].forEach(function (name) {
        drop.addEventListener(name, function (ev) {
          ev.preventDefault();
          drop.classList.add('dragging');
        });
      });
      ['dragleave', 'drop'].forEach(function (name) {
        drop.addEventListener(name, function (ev) {
          ev.preventDefault();
          drop.classList.remove('dragging');
        });
      });
      drop.addEventListener('drop', function (ev) {
        var files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files.length) handleImport(files);
      });
    }
    var removeAll = document.getElementById('local-remove-all');
    if (removeAll && !removeAll.dataset.wired) {
      removeAll.dataset.wired = '1';
      removeAll.addEventListener('click', function () {
        if (removeAll.getAttribute('data-armed')) {
          removeAll.removeAttribute('data-armed');
          removeAll.textContent = 'remove all local files';
          removeAllLocal().then(renderLocalPage);
          return;
        }
        removeAll.setAttribute('data-armed', '1');
        removeAll.textContent = 'confirm remove all?';
        setTimeout(function () {
          removeAll.removeAttribute('data-armed');
          removeAll.textContent = 'remove all local files';
        }, 5000);
      });
    }
    renderLocalPage();
  }

  function initOfflinePage() {
    renderOfflinePage();
  }

  // settings cap control (settings_markup in build.py)
  function initSettingsCap() {
    var sel = document.getElementById('set-storage-cap');
    if (!sel) return;
    if (!sel.dataset.wired) {
      sel.dataset.wired = '1';
      sel.value = String(Math.round(capBytes() / (1024 * 1024 * 1024)));
      sel.addEventListener('change', function () {
        setCapBytes(Number(sel.value) * 1024 * 1024 * 1024);
        toast('storage cap ' + sel.value + ' gb');
      });
      var note = document.getElementById('set-storage-note');
      if (note) {
        ready.then(function () {
          var m = meterText();
          note.textContent = formatBytes(m.used) + ' on this device (' +
            m.dlCount + ' downloaded, ' + m.localCount + ' local), ' +
            formatBytes(m.autoBytes) + ' cached from listening. ' +
            'manage them on the offline page.';
        });
      }
    }
    var autoSel = document.getElementById('set-autocache-cap');
    if (autoSel && !autoSel.dataset.wired) {
      autoSel.dataset.wired = '1';
      autoSel.value = String(autoCapBytes());
      autoSel.addEventListener('change', function () {
        setAutoCapBytes(Number(autoSel.value));
        // off clears; a smaller cap evicts down to it now.
        var done = Number(autoSel.value) > 0
          ? trimAutoCache(0).then(function () { changed(); })
          : clearAutoCache();
        done.then(function () {
          toast(Number(autoSel.value) > 0
            ? 'auto-cache cap ' + formatBytes(Number(autoSel.value))
            : 'automatic caching off, cached tracks cleared');
        });
      });
    }
  }

  window.__spaOffline = { init: initOfflinePage, destroy: function () {} };
  window.__spaLocal = { init: initLocalPage, destroy: function () {} };
  window.__spaOfflineSettings = { init: initSettingsCap };

  window.PlayerOffline = {
    ready: ready,
    refresh: refreshState,
    isDownloaded: function (id) { return !!downloadedPresent[id]; },
    isCached: function (id) { return !!autoPresent[id]; },
    notePlayed: notePlayed,
    removeAuto: function (id) {
      return removeAuto(id).then(function () { changed(); });
    },
    clearAutoCache: clearAutoCache,
    autoCapBytes: autoCapBytes,
    setAutoCapBytes: setAutoCapBytes,
    hasDownloadRecord: function (id) { return !!downloadRecords[id]; },
    download: function (track, onProgress) {
      return downloadMany([track], function (p) {
        if (onProgress) onProgress(p.got, p.bytes);
      });
    },
    downloadMany: downloadMany,
    removeDownload: removeDownload,
    removeAllDownloads: removeAllDownloads,
    importFiles: importFiles,
    removeLocal: removeLocal,
    removeAllLocal: removeAllLocal,
    localTrack: localTrack,
    usage: meterText,
    capBytes: capBytes,
    setCapBytes: setCapBytes,
    decorateRows: decorateRows,
    renderOfflinePage: renderOfflinePage,
    renderLocalPage: renderLocalPage,
    _pure: pure,
  };

  function autoInit() {
    if (document.getElementById('offline-list')) initOfflinePage();
    if (document.getElementById('local-list')) initLocalPage();
    initSettingsCap();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInit);
  } else {
    autoInit();
  }
})();
