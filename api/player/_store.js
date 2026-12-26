// api/player/_store.js — file-backed kv for the api-box service.
// implements exactly the command surface _lib/handlers use against
// upstash (GET SET[EX|NX] DEL GETDEL LPUSH LRANGE MGET) so the same
// handler modules run on the box unchanged (docs/api-box-migration.md).
// single process, atomic write-rename, expiry swept lazily on access.
'use strict';

const fs = require('fs');
const path = require('path');

let file = null;
let data = null; // { key: {v: string|string[], exp: epochMs|null} }

function sweepExpired() {
  // expired entries are dead weight: canonical store reached
  // 9.5mb with 9.3mb expired (wave 3b flip audit), and parsing
  // that under the tenant heap cap OOM-aborted the host.
  // sweep on init and before every save so the file (and the
  // resident parsed copy) stays live-sized.
  if (!data) return 0;
  const now = Date.now();
  let dropped = 0;
  for (const [k, e] of Object.entries(data)) {
    if (e && e.exp && e.exp <= now) { delete data[k]; dropped += 1; }
  }
  return dropped;
}

function init(storeFile) {
  file = storeFile;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object') data = {};
  } catch (e) { data = {}; }
  if (sweepExpired()) save();
  return data;
}

// persistence is coalesced + async (dec 14 2026 timeout hunt):
// every poll/heartbeat used to do several synchronous whole-file
// write+renames on the request path, serializing the event loop
// behind disk. in-memory data is authoritative; writes batch
// within SAVE_DEBOUNCE_MS and never block a response. a crash
// loses at most that window of now/cmd state (both self-heal:
// heartbeat re-sends, commands expire in 60s). flush() on
// shutdown closes the window for clean restarts/deploys.
const SAVE_DEBOUNCE_MS = 100;
let saveTimer = null;
let saveInFlight = false;
let saveDirty = false;

function save() {
  if (!file) return;
  saveDirty = true;
  if (saveTimer || saveInFlight) return;
  saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  if (saveTimer.unref) saveTimer.unref();
}

function flushSave() {
  saveTimer = null;
  if (!file || !saveDirty || saveInFlight) return;
  saveDirty = false;
  saveInFlight = true;
  sweepExpired();
  const tmp = file + '.tmp';
  const snapshot = JSON.stringify(data);
  fs.mkdir(path.dirname(file), { recursive: true }, (mkdirErr) => {
    if (mkdirErr) { saveInFlight = false; saveDirty = true; return; }
    fs.writeFile(tmp, snapshot, (writeErr) => {
      if (writeErr) { saveInFlight = false; saveDirty = true; return; }
      fs.rename(tmp, file, (renameErr) => {
        saveInFlight = false;
        if (renameErr) saveDirty = true;
        if (saveDirty) save();
      });
    });
  });
}

// synchronous flush for shutdown signals / tests.
function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!file || !saveDirty) return;
  sweepExpired();
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
  saveDirty = false;
}

function live(key) {
  const e = data[key];
  if (!e) return null;
  if (e.exp && e.exp <= Date.now()) { delete data[key]; return null; }
  return e;
}

function exec(cmd) {
  const [op, key, ...rest] = cmd.map((c) => (c === null || c === undefined ? '' : String(c)));
  switch (op.toUpperCase()) {
    case 'GET': {
      const e = live(key);
      return e ? (Array.isArray(e.v) ? null : e.v) : null;
    }
    case 'GETDEL': {
      const e = live(key);
      if (!e) return null;
      delete data[key]; save();
      return Array.isArray(e.v) ? null : e.v;
    }
    case 'DEL': {
      let n = 0;
      for (const k of [key, ...rest]) if (live(k)) { delete data[k]; n += 1; }
      if (n) save();
      return n;
    }
    case 'SET': {
      const value = rest[0];
      let nx = false; let exp = null;
      for (let i = 1; i < rest.length; i += 1) {
        const flag = rest[i].toUpperCase();
        if (flag === 'NX') nx = true;
        else if (flag === 'EX') { exp = Date.now() + Number(rest[i + 1]) * 1000; i += 1; }
        else if (flag === 'PX') { exp = Date.now() + Number(rest[i + 1]); i += 1; }
      }
      if (nx && live(key)) return null;
      data[key] = { v: value, exp };
      save();
      return 'OK';
    }
    case 'LPUSH': {
      let e = live(key);
      if (!e) { e = { v: [], exp: null }; data[key] = e; }
      if (!Array.isArray(e.v)) e.v = [e.v];
      for (const v of rest) e.v.unshift(v);
      save();
      return e.v.length;
    }
    case 'LRANGE': {
      const e = live(key);
      if (!e || !Array.isArray(e.v)) return [];
      let start = Number(rest[0]); let stop = Number(rest[1]);
      if (start < 0) start = Math.max(0, e.v.length + start);
      if (stop < 0) stop = e.v.length + stop;
      return e.v.slice(start, stop + 1);
    }
    case 'MGET': {
      return [key, ...rest].map((k) => {
        const e = live(k);
        return e && !Array.isArray(e.v) ? e.v : null;
      });
    }
    default:
      throw Object.assign(new Error(`unsupported store command: ${op}`), { status: 502 });
  }
}

async function pipeline(commands) {
  if (!data) init(process.env.PLAYER_STORE_FILE);
  return commands.map(exec);
}

module.exports = { init, pipeline, exec, flush, sweepExpired, _data: () => data };
