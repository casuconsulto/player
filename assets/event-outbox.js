// assets/event-outbox.js — event-sourced listen tracking, client
// half (stage 1 of offline la.playa, oz Dec 11, 2026).
//
// every play/listen event is written to an IndexedDB outbox FIRST,
// then synced in batches to POST /api/player/events. events made
// offline (or on a flaky connection, where the old sendBeacon
// deltas silently vanished) keep their client_ts and land on the
// right day when sync eventually succeeds. the server dedupes by
// event_id, so retries are free; the client deletes an event from
// the outbox only when the server acks it (accepted, duplicate, or
// rejected — rejected will never succeed and must not poison the
// queue).
//
// identity: the outbox stores sid, via, and whether an oz token was
// present when the event happened (oz_present) — never the token
// itself. the token is read from localstorage and attached at send
// time; the server marks oz:true only on oz_present events, so a
// visitor event queued before oz logged in on this browser stays
// a visitor event.
//
// shared by the shell (assets/index-player.js) and track pages
// (assets/player.js): load this file before either. both call
//   PlayerEvents.record({ type, track_id, listened_seconds, via })
// and this module owns storage + sync. if IndexedDB is unavailable
// (private mode), events queue in memory and flush best-effort —
// no worse than the old direct posts.
(function () {
  'use strict';
  if (window.PlayerEvents) return;

  var ENDPOINT = '/api/player/events';
  var DB_NAME = 'player-events';
  var STORE = 'outbox';
  var BATCH_CAP = 200;      // server cap; client chunks to match
  var OUTBOX_CAP = 5000;    // drop oldest beyond this (console note)
  var FLUSH_DEBOUNCE_MS = 1500;
  var FLUSH_PERIOD_MS = 60000;
  var SID_KEY = 'player:session';
  var OZ_TOKEN_KEY = 'player:ozToken';

  function mintId() {
    try {
      if (window.crypto && window.crypto.randomUUID) {
        return window.crypto.randomUUID();
      }
    } catch (e) { /* fall through */ }
    var hex = '0123456789abcdef';
    var s = '';
    for (var i = 0; i < 32; i++) s += hex[Math.floor(Math.random() * 16)];
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) +
      '-' + s.slice(16, 20) + '-' + s.slice(20, 32);
  }

  function stored(key) {
    try { return window.localStorage.getItem(key) || ''; }
    catch (e) { return ''; }
  }

  // ---- storage: IndexedDB with in-memory fallback ------------------
  var memoryQueue = [];   // fallback when IDB is unavailable
  var idbOk = typeof window.indexedDB !== 'undefined';
  var dbPromise = null;

  function openDb() {
    if (!idbOk) return Promise.reject(new Error('no indexeddb'));
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req = window.indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            var store = db.createObjectStore(STORE, { keyPath: 'event_id' });
            store.createIndex('client_ts', 'client_ts');
          }
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      }).catch(function (e) {
        idbOk = false;
        dbPromise = null;
        throw e;
      });
    }
    return dbPromise;
  }

  function tx(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var store = t.objectStore(STORE);
        var out;
        try { out = fn(store); } catch (e) { reject(e); return; }
        t.oncomplete = function () { resolve(out && out.result); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  function putEvent(ev) {
    if (!idbOk) { memoryQueue.push(ev); return Promise.resolve(); }
    return tx('readwrite', function (store) { store.put(ev); })
      .catch(function () { memoryQueue.push(ev); });
  }

  function readBatch(limit) {
    if (!idbOk) return Promise.resolve(memoryQueue.slice(0, limit));
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var out = [];
        var req = db.transaction(STORE, 'readonly')
          .objectStore(STORE).index('client_ts').openCursor();
        req.onsuccess = function () {
          var cursor = req.result;
          if (cursor && out.length < limit) {
            out.push(cursor.value);
            cursor.continue();
          } else resolve(out);
        };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function () { return memoryQueue.slice(0, limit); });
  }

  function deleteEvents(ids) {
    if (!ids.length) return Promise.resolve();
    var drop = {};
    ids.forEach(function (id) { drop[id] = true; });
    memoryQueue = memoryQueue.filter(function (ev) { return !drop[ev.event_id]; });
    if (!idbOk) return Promise.resolve();
    return tx('readwrite', function (store) {
      ids.forEach(function (id) { store.delete(id); });
    }).catch(function () {});
  }

  function countEvents() {
    if (!idbOk) return Promise.resolve(memoryQueue.length);
    return tx('readonly', function (store) { return store.count(); })
      .catch(function () { return memoryQueue.length; });
  }

  // keep a permanently-offline device from growing the outbox
  // forever: past the cap, oldest events are dropped.
  function trimOutbox() {
    return countEvents().then(function (n) {
      if (n <= OUTBOX_CAP) return;
      var excess = n - OUTBOX_CAP;
      console.warn('player-events: outbox over cap, dropping ' +
        excess + ' oldest events');
      if (!idbOk) { memoryQueue.splice(0, excess); return; }
      return readBatch(excess).then(function (old) {
        return deleteEvents(old.map(function (ev) { return ev.event_id; }));
      });
    }).catch(function () {});
  }

  // ---- sync ---------------------------------------------------------
  var flushing = false;
  var flushTimer = null;
  var retryDelayMs = 5000;

  function buildBody(events) {
    var body = { events: events };
    var sid = stored(SID_KEY);
    if (sid) body.sid = sid;
    var tok = stored(OZ_TOKEN_KEY);
    // attach the token only if some event in the batch was made
    // while logged in; the server scopes oz:true per event anyway.
    if (tok && events.some(function (ev) { return ev.oz_present; })) {
      body.oztoken = tok;
    }
    return body;
  }

  function flush() {
    if (flushing) return Promise.resolve(false);
    flushing = true;
    return readBatch(BATCH_CAP).then(function (events) {
      if (!events.length) { flushing = false; return true; }
      return fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBody(events)),
        keepalive: true,
      }).then(function (res) {
        if (!res.ok) throw new Error('events ingest ' + res.status);
        return res.json();
      }).then(function (ack) {
        var done = [].concat(ack.accepted || [], ack.duplicates || [],
          (ack.rejected || []).map(function (r) { return r.id; })
            .filter(Boolean));
        retryDelayMs = 5000;
        return deleteEvents(done).then(function () {
          flushing = false;
          // more waiting? keep draining in this pass.
          if (events.length >= BATCH_CAP) return flush();
          return true;
        });
      });
    }).catch(function () {
      flushing = false;
      // offline or server down: events stay queued; back off.
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = setTimeout(flush, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 5 * 60 * 1000);
      return false;
    });
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(function () {
      flushTimer = null;
      flush();
    }, FLUSH_DEBOUNCE_MS);
  }

  // pagehide: last chance. sendBeacon can't read the ack, so events
  // stay in the outbox and dedupe on the server makes the eventual
  // re-send harmless. beacon payload cap is ~64kb; chunk smaller.
  function flushBeacon() {
    return readBatch(100).then(function (events) {
      if (!events.length) return;
      var body = JSON.stringify(buildBody(events));
      if (body.length < 60000 && navigator.sendBeacon) {
        navigator.sendBeacon(ENDPOINT,
          new Blob([body], { type: 'application/json' }));
      } else {
        fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body,
          keepalive: true,
        }).catch(function () {});
      }
    }).catch(function () {});
  }

  // ---- public api ---------------------------------------------------
  function record(fields) {
    var ev = {
      event_id: mintId(),
      type: fields.type,
      track_id: fields.track_id,
      listened_seconds: Math.round(fields.listened_seconds || 0),
      client_ts: new Date().toISOString(),
      sid: stored(SID_KEY) || undefined,
      oz_present: !!stored(OZ_TOKEN_KEY),
    };
    if (fields.via === 'share') ev.via = 'share';
    // local files (stage 3): the server has no _meta for them, so
    // title/artist ride along — for local: ids only. library
    // events never carry client display text; _meta is truth.
    if (typeof fields.track_id === 'string' &&
        fields.track_id.indexOf('local:') === 0) {
      if (fields.title) ev.title = String(fields.title).slice(0, 200);
      if (fields.artist) ev.artist = String(fields.artist).slice(0, 200);
    }
    if (!ev.sid) delete ev.sid;
    return putEvent(ev).then(function () {
      trimOutbox();
      scheduleFlush();
      return ev;
    });
  }

  window.addEventListener('online', function () { flush(); });
  window.addEventListener('pagehide', function () { flushBeacon(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flushBeacon();
    else flush();
  });
  setInterval(function () { flush(); }, FLUSH_PERIOD_MS);
  // drain anything queued by a previous session (offline listens
  // from last time land now, with their original client_ts).
  scheduleFlush();

  window.PlayerEvents = {
    record: record,
    flush: flush,
    // test hooks (jsdom suite drives these; harmless in prod)
    _count: countEvents,
    _readBatch: readBatch,
    _memoryQueue: function () { return memoryQueue.slice(); },
  };
})();
