// _ssr.js — server-rendered library pages (dec 12, 2026).
//
// oz directive: the generated page trees (listen/ 4,389 pages, track/
// 1,463, artist/, album/, index, files/, artists/, albums/) should
// absolutely be ssr, not baked files re-uploaded on every library
// change (that was the vercel api-upload-free wall). this handler
// renders those urls on demand from track data, inside the existing
// single router function — no new vercel function.
//
// markup truth stays in build.py: it generates _ssr-templates.js
// (boot/legacy scripts, header variants, filter input, player chrome)
// and _tracks.js (baked seed + added snapshot). composition here
// mirrors the page blocks build.py used to write, byte for byte where
// the inputs are the same.
//
// data: seed tracks are baked; /add downloads sync once from the
// pond snapshot, then versioned deltas stream over sse (library
// pubsub, oz dec 20 2026 -- no polling library.json; the old 60s
// ttl re-fetch was ~60GB/mo of ec2 egress). merged, so a new
// download appears with no redeploy. fetch failure falls back to the baked
// added snapshot — stale, never broken. /data.json is served from the
// same merged library so the client registry sees downloads too.
// design: docs/ssr-migration.md.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const TPL = require('./_ssr-templates');
const corpus = require('./_corpus');

const SITE = TPL.site;
const OG = SITE + '/assets/og-image.png';
const ADD_SERVICE = (process.env.ADD_SERVICE_URL || TPL.addService || '')
  .replace(/\/+$/, '');
const LIBRARY_SOURCES = ['youtube', 'soundcloud', 'suno', 'stems'];

// ---- small helpers (mirrors of build.py) ----------------------------

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function dur(ms) {
  // python round() is banker's rounding; replicate so durations match
  // the baked pages at .5 boundaries.
  const x = ms / 1000;
  const f = Math.floor(x);
  const frac = x - f;
  let s;
  if (frac > 0.5) s = f + 1;
  else if (frac < 0.5) s = f;
  else s = f % 2 === 0 ? f : f + 1;
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function plural(n) {
  return n + ' track' + (n !== 1 ? 's' : '');
}

function slugify(s) {
  const folded = String(s).normalize('NFKD').replace(/\p{M}/gu, '');
  const ascii = folded.replace(/[^\x00-\x7f]/g, '');
  return ascii.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'artist';
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function shortIdFor(trackId) {
  const digest = crypto.createHash('sha256').update(trackId, 'utf8').digest();
  let n = BigInt('0x' + digest.subarray(0, 6).toString('hex')) % (62n ** 8n);
  let s = '';
  while (n > 0n) { s = B62[Number(n % 62n)] + s; n /= 62n; }
  return s.padStart(8, '0');
}

// legacy uuid v5 alias (namespace from build.py SHORT_ID_NS)
const SHORT_ID_NS = Buffer.from('b22c032a21a648cd9257fe92588a9237', 'hex');
function uuidAliasFor(trackId) {
  const hash = crypto.createHash('sha1')
    .update(SHORT_ID_NS).update(trackId, 'utf8').digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16),
    h.slice(16, 20), h.slice(20)].join('-');
}

// ---- library assembly -------------------------------------------------
// order mirrors build.py: soundcloud (artist, title), suno v45 then
// published (newest first, title tiebreak), suno-added / youtube
// (newest first), yung innanet (loader order). prev/next follow it.

function cmpStr(a, b) {
  // python sorted() compares by codepoint; js default by utf-16 unit.
  // stylised unicode artist names order differently — match python.
  const aa = [...a], bb = [...b];
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    const d = aa[i].codePointAt(0) - bb[i].codePointAt(0);
    if (d) return d;
  }
  return aa.length - bb.length;
}

function transformAdded(e) {
  let durS = Number(e.duration);
  if (durS > 10000) durS = durS / 1000;
  const prefix = { youtube: 'yt-', soundcloud: 'sc-', suno: 'suno-', stems: 'stems-' }[e.source];
  const t = {
    id: e.id,
    slug: prefix + String(e.id).split(':').slice(1).join(':'),
    title: e.title,
    artist: e.artist,
    album: (e.album || '').trim() || null,
    cover_url: e.cover_url || null,
    duration_ms: Math.round(durS * 1000),
    audio_url: e.audio_url,
    source: e.source,
    suno_group: e.source === 'suno' ? 'published' : null,
    permalink_url: e.origin_url || e.audio_url,
    account: e.source === 'soundcloud'
      ? (String(e.origin_url || '').split('/')[3] || null) : null,
    created_at: e.added_at || null,
    added: true,
    year: e.year || null,
    track_number: e.track_number || null,
    lyrics: (e.lyrics || '').trim() || null,
    synced_lyrics: (e.synced_lyrics || '').trim() || null,
    // pond source-playlist facts (dec 22, 2026): la.playa derives
    // downloaded playlists from these (_system-playlists.js).
    source_playlist: (e.source_playlist
      && typeof e.source_playlist === 'object')
      ? e.source_playlist : null,
  };
  t.short_id = shortIdFor(t.id);
  return t;
}

// [v5.5] remasters of v4.5 originals are not needed (oz, dec 16
// 2026; build.py applies the same rule to the baked seed): drop a
// suno "<title> [v5.5]" when a v45-originals track shares the
// title. unique [v5.5] tracks stay, except titles oz named
// explicitly (dec 16 2026: "Terra Firma (1213 v5.5)"). this
// guards the live pond merge, which bypasses build.py.
const EXCLUDED_TITLES = new Set(['terra firma (1213 v5.5)']);
function isV55Remaster(title, v45Titles) {
  if (EXCLUDED_TITLES.has((title || '').normalize('NFKC').trim().toLowerCase())) return true;
  const m = /^(.*?)\s*\[v5\.5\]\s*$/i.exec(title || '');
  return !!m && v45Titles.has(m[1].normalize('NFKC').trim().toLowerCase());
}

// display artist renames: 888hgc shows as hgc (oz dec 17, 2026);
// ozmos shows as ożmøs (oz dec 18, 2026 — new suno clip arrived
// as ożmøs, split the artist 576/1; ożmøs canonical, ozmos the
// search alias). everywhere web. build.py renames at bake time;
// this covers the live pond merge (raw added entries) and any
// baked snapshot from before the rename. urls untouched; the
// old name stays a search alias in trackLi / artist-row
// data-title.
const ARTIST_RENAMES = { '888hgc': 'hgc', 'ozmos': 'ożmøs' };
// canonical display name -> pre-rename name, kept searchable.
const SEARCH_ALIASES = { 'hgc': '888hgc', 'ożmøs': 'ozmos' };
function renameArtist(name) {
  return ARTIST_RENAMES[name] || name;
}
function searchAlias(artist, account) {
  let alias = SEARCH_ALIASES[artist] ? ' ' + SEARCH_ALIASES[artist] : '';
  if (account && !alias.includes(account)) alias += ' ' + account;
  return alias;
}

// soundcloud display names + backfilled art (oz dec 18, 2026):
// artist is the account's actual name, not the slug; the slug
// rides as `account`. build.py bakes both; this covers the live
// pond merge (raw entries carry slug artist) and any baked
// snapshot from before the backfill. manifest: _sc-meta.js,
// generated from soundcloud-meta.json (fetch-soundcloud-meta.py).
const AUDIO_HOST = 'https://audio.casuconsulto.click';
function applyScMeta(t) {
  if (t.source !== 'soundcloud') return t;
  const SC_META = corpus.soundcloudMeta();
  const account = t.account
    || String(t.permalink_url || '').split('/')[3] || null;
  const name = account && SC_META.accounts[account];
  const entry = SC_META.tracks[String(t.id).split(':')[1]];
  if (!name && !entry && account === t.account) return t;
  return {
    ...t,
    account,
    artist: name || renameArtist(t.artist),
    cover_url: entry ? AUDIO_HOST + '/' + entry.file : t.cover_url,
  };
}

function assemble(seed, added) {
  seed = seed.map((t) => applyScMeta(ARTIST_RENAMES[t.artist]
    ? { ...t, artist: ARTIST_RENAMES[t.artist] } : t));
  added = added.map((t) => applyScMeta(ARTIST_RENAMES[t.artist]
    ? { ...t, artist: ARTIST_RENAMES[t.artist] } : t));
  const seedIds = new Set(seed.map((t) => t.id));
  const v45Titles = new Set(seed
    .filter((t) => t.suno_group === 'v45-originals')
    .map((t) => (t.title || '').normalize('NFKC').trim().toLowerCase()));
  const keep = (t) => !(t.source === 'suno'
    && isV55Remaster(t.title, v45Titles));
  const all = seed.filter(keep)
    .concat(added.filter((t) => !seedIds.has(t.id) && keep(t)));
  const sc = all.filter((t) => t.source === 'soundcloud')
    .sort((a, b) => cmpStr(a.artist.toLowerCase(), b.artist.toLowerCase())
      || cmpStr(a.title.toLowerCase(), b.title.toLowerCase()));
  const suGroup = (g) => all.filter((t) => t.suno_group === g && !t.added)
    .sort((a, b) => cmpStr(b.created_at || '', a.created_at || '')
      || cmpStr(a.title.toLowerCase(), b.title.toLowerCase()));
  const newest = (lst) => lst
    .sort((a, b) => cmpStr(b.created_at || '', a.created_at || ''));
  const tracks = sc
    .concat(suGroup('v45-originals'))
    .concat(suGroup('published'))
    .concat(newest(all.filter((t) => t.source === 'suno' && t.added)))
    .concat(newest(all.filter((t) => t.source === 'youtube')))
    .concat(all.filter((t) => t.source === 'yung-innanet'))
    .concat(all.filter((t) => t.source === 'stems')
      .sort((a, b) => cmpStr(a.album || '', b.album || '')
        || (a.track_number || 0) - (b.track_number || 0)
        || cmpStr(a.title.toLowerCase(), b.title.toLowerCase())));
  tracks.forEach((t, i) => {
    t.prev_slug = i > 0 ? tracks[i - 1].slug : null;
    t.next_slug = i < tracks.length - 1 ? tracks[i + 1].slug : null;
    if (!t.short_id) t.short_id = shortIdFor(t.id);
  });
  return tracks;
}

function buildIndexes(tracks) {
  const bySlug = new Map(), byId = new Map(), byShort = new Map();
  for (const t of tracks) {
    bySlug.set(t.slug, t);
    byId.set(t.id, t);
    byShort.set(t.short_id, t);
  }
  const artistTracks = new Map();
  const artistAccounts = new Map();
  for (const t of tracks) {
    if (!artistTracks.has(t.artist)) artistTracks.set(t.artist, []);
    artistTracks.get(t.artist).push(t);
    if (t.account) {
      if (!artistAccounts.has(t.artist)) {
        artistAccounts.set(t.artist, new Set());
      }
      artistAccounts.get(t.artist).add(t.account);
    }
  }
  const artistNames = [...artistTracks.keys()].sort(cmpStr);
  const artistSlug = new Map(artistNames.map((a) => {
    // ożmøs keeps /artist/ozmos/ (slugify drops ø -> "ozms").
    if (a === 'ożmøs') return [a, 'ozmos'];
    // soundcloud display names keep the account slug as page url
    // (hgc excepted, dec 17 rename); mirrors build.py.
    const accounts = [...(artistAccounts.get(a) || [])];
    if (accounts.length === 1) {
      return [a, accounts[0] === '888hgc' ? 'hgc' : accounts[0]];
    }
    return [a, slugify(a)];
  }));
  const artistBySlug = new Map(artistNames.map((a) => [artistSlug.get(a), a]));
  const albums = new Map();
  for (const t of tracks) {
    const alb = (t.album || '').trim() || 'Unknown Album';
    const key = t.artist + '\x00' + alb;
    if (!albums.has(key)) albums.set(key, { artist: t.artist, album: alb, tracks: [] });
    albums.get(key).tracks.push(t);
  }
  const albumKeys = [...albums.values()].sort((x, y) =>
    cmpStr(x.artist.toLowerCase(), y.artist.toLowerCase())
    || cmpStr(x.album.toLowerCase(), y.album.toLowerCase()));
  const usedSlugs = new Set();
  const albumBySlug = new Map();
  for (const rec of albumKeys) {
    // ożmøs albums keep their ozmos-… slugs (see artist slug).
    const base = slugify((rec.artist === 'ożmøs' ? 'ozmos' : rec.artist)
      + ' - ' + rec.album);
    let slug = base, n = 2;
    while (usedSlugs.has(slug)) { slug = base + '-' + n; n += 1; }
    usedSlugs.add(slug);
    rec.slug = slug;
    albumBySlug.set(slug, rec);
  }
  // search haystack, precomputed once per rebuild (wave 3 cap
  // work): library search used to lowercase title/artist/album
  // for every track on every query. parallel to tracks, never a
  // track field — data.json must not grow a haystack key.
  const haystacks = tracks.map((t) =>
    `${t.title || ''} ${t.artist || ''} ${t.album || ''}`.toLowerCase());
  return { tracks, bySlug, byId, byShort, artistNames, artistSlug,
    artistBySlug, artistTracks, albumKeys, albumBySlug, uuidMap: null,
    haystacks };
}

let seedRows = null; // corpus rows with !added (refs, not copies)
let bakedAddedRows = null; // corpus rows with added (fallback)
function bakedRows() {
  if (!seedRows) {
    seedRows = corpus.tracks().filter((t) => !t.added);
    bakedAddedRows = corpus.tracks().filter((t) => t.added);
  }
  return { seed: seedRows, added: bakedAddedRows };
}
let cache = null; // {at, lib}
let syncState = null; // {epoch, version, expiresAt, addedById:Map}
let syncing = null;
let subscribed = false;

function rebuildLibrary() {
  const baked = bakedRows();
  const added = syncState
    ? [...syncState.addedById.values()]
    : baked.added;
  // no row copies (wave 3 corpus dedupe): assemble's prev/next/
  // short_id writes are idempotent refreshes on the corpus rows
  // themselves; renamed/sc-meta rows still copy in assemble.
  const lib = buildIndexes(assemble(baked.seed, added));
  cache = { at: Date.now(), lib };
  return lib;
}

// inverse of transformAdded, for the disk cache: the cache
// stores pond-shaped entries, derived from the transformed rows
// at persist time instead of holding a second rawById copy of
// every added track in heap (wave 3 corpus dedupe).
function entryFromTrack(t) {
  return {
    id: t.id, source: t.source, title: t.title, artist: t.artist,
    album: t.album, cover_url: t.cover_url,
    duration: t.duration_ms / 1000, audio_url: t.audio_url,
    origin_url: t.permalink_url, added_at: t.created_at,
    year: t.year, track_number: t.track_number,
    lyrics: t.lyrics, synced_lyrics: t.synced_lyrics,
    source_playlist: t.source_playlist,
  };
}

function addedMapFromEntries(entries) {
  const map = new Map();
  for (const e of entries || []) {
    if (!e || map.has(e.id)) continue;
    if (!LIBRARY_SOURCES.includes(e.source)) continue;
    map.set(e.id, transformAdded(e));
  }
  return map;
}

// disk cache for short-lived ssr processes (preview renders spawn
// node per request): cache {epoch, version, expiresAt, entries} on
// disk, cold start delta-syncs via events?replay=1 (bytes ~0 when
// unchanged) instead of re-syncing the full snapshot per page.
// long-lived services (LIBRARY_SUBSCRIBE=1 in their unit) also hold
// the sse stream; oneshot processes never subscribe -- a held stream
// would keep the render process alive after the page is done.
const LIBRARY_CACHE_FILE = process.env.LIBRARY_CACHE_FILE
  || path.join(__dirname, '.library-cache.json');
function persistLibraryCache() {
  if (!syncState || process.env.SSR_NO_LIVE) return;
  try {
    fs.writeFileSync(LIBRARY_CACHE_FILE + '.tmp', JSON.stringify({
      epoch: syncState.epoch, version: syncState.version,
      expiresAt: syncState.expiresAt,
      entries: [...syncState.addedById.values()].map(entryFromTrack),
    }));
    fs.renameSync(LIBRARY_CACHE_FILE + '.tmp', LIBRARY_CACHE_FILE);
  } catch (e) { /* cache is an optimization, never fatal */ }
}
function loadLibraryCache() {
  try {
    const cached = JSON.parse(
      fs.readFileSync(LIBRARY_CACHE_FILE, 'utf8'));
    if (!cached || !Array.isArray(cached.entries)
        || Date.now() > cached.expiresAt) return false;
    syncState = {
      epoch: cached.epoch, version: cached.version,
      expiresAt: cached.expiresAt,
      addedById: addedMapFromEntries(cached.entries),
    };
    rebuildLibrary();
    return true;
  } catch (e) { return false; }
}
async function deltaSync() {
  // replay retained deltas after our version; true when caught up
  // (including no deltas), false when snapshot resync is required.
  const url = ADD_SERVICE + '/api/library/events?epoch='
    + encodeURIComponent(syncState.epoch)
    + '&since=' + syncState.version + '&replay=1';
  const r = await fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) return false;
  const text = await r.text();
  for (const frame of text.split('\n\n')) {
    let event = 'message', data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    if (!data) continue;
    if (event === 'resync') return false;
    if (event === 'delta' && !applyDelta(JSON.parse(data))) {
      return false;
    }
  }
  return true;
}

// sync once (caps shape): snapshot carries epoch+version+ttl; the
// cache then lives on deltas. resync only on epoch change, version
// gap, server resync event, or ttl expiry -- never on a timer poll.
async function syncSnapshot() {
  if (syncing) return syncing;
  syncing = (async () => {
    if (!process.env.SSR_NO_LIVE && ADD_SERVICE) {
      if (!syncState && loadLibraryCache()) {
        try {
          if (await deltaSync()) {
            subscribeLibrary();
            return cache.lib;
          }
        } catch (e) { /* stale disk cache stands, subscribe heals */ 
          subscribeLibrary();
          return cache.lib;
        }
        syncState = null; // gap/epoch: full snapshot below
      }
      try {
        const r = await fetch(ADD_SERVICE + '/api/library/snapshot',
          { signal: AbortSignal.timeout(8000) });
        if (r.ok) {
          const snap = await r.json();
          if (snap && Array.isArray(snap.entries)) {
            syncState = {
              epoch: snap.epoch,
              version: snap.version,
              expiresAt: Date.now()
                + (snap.ttl_seconds || 86400) * 1000,
              addedById: addedMapFromEntries(snap.entries),
            };
            persistLibraryCache();
            const lib = rebuildLibrary();
            subscribeLibrary();
            return lib;
          }
        }
      } catch (e) { /* baked/warm cache stands */ }
    }
    if (cache) return cache.lib;
    return rebuildLibrary();
  })().finally(() => { syncing = null; });
  return syncing;
}

function applyDelta(delta) {
  if (!syncState || delta.epoch !== syncState.epoch) return false;
  if (delta.version !== syncState.version + 1) return false;
  for (const change of delta.changes || []) {
    if (change.op === 'delete') {
      syncState.addedById.delete(change.id);
    } else if (change.op === 'upsert' && change.entry
        && LIBRARY_SOURCES.includes(change.entry.source)) {
      syncState.addedById.set(change.id,
        transformAdded(change.entry));
    } else if (change.op === 'upsert') {
      syncState.addedById.delete(change.id);
    }
  }
  syncState.version = delta.version;
  persistLibraryCache();
  rebuildLibrary();
  return true;
}

// sse subscription with reconnect: Last-Event-ID semantics ride the
// epoch/since query; the pond replays retained deltas after `since`,
// so a dropped connection heals without a snapshot unless the gap
// outgrew the retained window (server sends event:resync then).
function subscribeLibrary() {
  if (subscribed || process.env.SSR_NO_LIVE || !ADD_SERVICE) return;
  if (process.env.LIBRARY_SUBSCRIBE !== '1') return; // oneshot ssr
  subscribed = true;
  (async () => {
    let backoff = 1000;
    try {
      while (syncState) {
        if (Date.now() > syncState.expiresAt) {
          await syncSnapshot();
          if (!syncState) break;
        }
        try {
          const url = ADD_SERVICE + '/api/library/events?epoch='
            + encodeURIComponent(syncState.epoch)
            + '&since=' + syncState.version;
          const r = await fetch(url, {
            headers: { Accept: 'text/event-stream' },
          });
          if (!r.ok || !r.body) throw new Error('events ' + r.status);
          backoff = 1000;
          const reader = r.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let needResync = false;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\n\n')) >= 0) {
              const frame = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let event = 'message', data = '';
              for (const line of frame.split('\n')) {
                if (line.startsWith('event: ')) event = line.slice(7);
                else if (line.startsWith('data: ')) data += line.slice(6);
              }
              if (!data) continue; // heartbeat comment
              const payload = JSON.parse(data);
              if (event === 'resync') { needResync = true; }
              else if (event === 'delta' && !applyDelta(payload)) {
                needResync = true;
              }
            }
            if (needResync) break;
          }
          try { await reader.cancel(); } catch (e) { /* closed */ }
          if (needResync) await syncSnapshot();
        } catch (e) {
          await new Promise((resolve) => setTimeout(resolve, backoff));
          backoff = Math.min(backoff * 2, 30000);
        }
      }
    } finally {
      subscribed = false;
    }
  })();
}

async function getLibrary() {
  if (cache) {
    if (syncState && Date.now() > syncState.expiresAt) {
      syncSnapshot().catch(() => {}); // ttl expiry resync, bg
    } else if (!syncState) {
      syncSnapshot().catch(() => {}); // cold sync failed; retry bg
    } else {
      subscribeLibrary();
    }
    return cache.lib;
  }
  return syncSnapshot();
}

// ---- markup (mirrors build.py page blocks) ----------------------------

function head(title, desc, url, ogImg) {
  return `<!doctype html>
<html lang="en" data-font="gohu" data-theme="hub">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${esc(url)}" />
<meta property="og:site_name" content="la.playa" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(desc)}" />
<meta property="og:image" content="${esc(ogImg)}" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="${esc(title)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(title)}" />
<meta name="twitter:description" content="${esc(desc)}" />
<meta name="twitter:image" content="${esc(ogImg)}" />
<meta name="theme-color" content="#050505" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="la.playa" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="manifest" href="/manifest.json" />
${TPL.bootScript}
${TPL.legacyScript}
<link rel="stylesheet" href="/assets/style.css" />
<link rel="stylesheet" href="/assets/fonts.css" />
<link rel="stylesheet" href="/assets/themes.css" />
<link rel="stylesheet" href="/assets/themes-playa.css" />
<link rel="stylesheet" href="/assets/themes-central.css" />
<link rel="stylesheet" href="/assets/themes-language.css" />
<link rel="stylesheet" href="/assets/living-background.css" />
<link rel="stylesheet" href="https://themes.casuconsulto.click/selector.css" />
<link rel="icon" href="/apple-touch-icon.png" />
</head>
`;
}

function trackLi(t, searchExtra, showArtist) {
  const src = t.source;
  const clip = t.suno_clip_id || (t.source === 'suno' ? t.id.slice(5) : '');
  const sunoAttr = clip ? ` data-suno-clip="${esc(clip)}"` : '';
  const addedAttr = t.added ? ' data-added="1"' : '';
  const shortAttr = t.short_id ? ` data-short="${esc(t.short_id)}"` : '';
  const albumAttr = t.album ? ` data-album="${esc(t.album)}"` : '';
  const yearAttr = t.year ? ` data-year="${esc(String(t.year))}"` : '';
  const trackAttr = t.track_number
    ? ` data-track="${esc(String(t.track_number))}"` : '';
  const coverAttr = t.cover_url ? ` data-cover="${esc(t.cover_url)}"` : '';
  const createdAttr = t.created_at
    ? ` data-created="${esc(String(t.created_at))}"` : '';
  const onSuno = t.suno_clip_id
    ? '<span class="on-suno" title="also on suno">on suno</span>' : '';
  const artist = showArtist
    ? `<span class="t-artist">${esc(t.artist)}</span>` : '';
  const cls = showArtist ? 't has-artist' : 't';
  return `<li data-title="${esc(t.title.toLowerCase())} ${esc(searchExtra.toLowerCase())}${searchAlias(t.artist, t.account)}">`
    + `<a class="${cls}" href="/track/${t.slug}/" data-id="${esc(t.id)}" `
    + `data-url="${esc(t.audio_url)}" data-dur="${t.duration_ms}" data-artist="${esc(t.artist)}" `
    + `data-source="${src}"${sunoAttr}${addedAttr}${shortAttr}${albumAttr}${yearAttr}${trackAttr}${coverAttr}${createdAttr}>`
    + `<span class="t-title">${esc(t.title)}</span>${artist}`
    + `<span class="src">${src}</span>${onSuno}`
    + `<span class="dur">[${dur(t.duration_ms)}]</span></a></li>`;
}

function srcTag(t) {
  const m = { soundcloud: 'soundcloud', youtube: 'youtube',
    'yung-innanet': 'yung innanet', stems: 'stems' };
  return m[t.source] || (t.suno_group ? 'suno / ' + t.suno_group
    : (t.added ? 'suno / added' : 'suno'));
}

function shellPage(title, desc, url, ogImg, header, content) {
  return head(title, desc, url, ogImg)
    + `<body>\n${header}\n${TPL.filterInput}\n<div id="spa-content">\n`
    + content + `\n</div>\n${TPL.chrome}\n</body>\n</html>\n`;
}

function renderIndex(lib) {
  const { tracks } = lib;
  const sections = [];
  const scArtists = [...new Set(tracks.filter(
    (t) => t.source === 'soundcloud').map((t) => t.artist))].sort(cmpStr);
  const scN = tracks.filter((t) => t.source === 'soundcloud').length;
  const scRows = scArtists.map((a) => {
    const lst = lib.artistTracks.get(a)
      .filter((t) => t.source === 'soundcloud');
    return `<li class="artist-row" data-artist="${esc(a)}" data-source="soundcloud" data-slug="${lib.artistSlug.get(a)}" data-title="${esc(a.toLowerCase())}${searchAlias(a, (lib.artistTracks.get(a)[0] || {}).account)}" data-tracks="${esc(lst.map((t) => t.title.toLowerCase()).join(' '))}"><a href="/artist/${lib.artistSlug.get(a)}/">${esc(a)} <span class="count">(${plural(lst.length)})</span></a></li>`;
  }).join('\n');
  sections.push(`<details class="group" data-group="soundcloud" id="soundcloud">\n`
    + `<summary class="ghead">soundcloud <span class="count">(${plural(scN)})</span></summary>\n`
    + `<div id="sc-artists">\n<ul class="artist-rows">\n${scRows}\n</ul>\n</div>\n</details>`);
  for (const [label, group] of [['suno — v45 originals', 'v45-originals'],
    ['suno — published', 'published']]) {
    const lst = tracks.filter((t) => t.suno_group === group && !t.added);
    const items = lst.map((t) => trackLi(t, t.artist + ' suno', true)).join('\n');
    sections.push(`<details class="group" data-group="suno-${group}" id="suno-${group}">\n`
      + `<summary class="ghead">${label} <span class="count">(${plural(lst.length)})</span></summary>\n`
      + `<ul class="tracks">\n${items}\n</ul>\n</details>`);
  }
  const suAdded = tracks.filter((t) => t.source === 'suno' && t.added);
  if (suAdded.length) {
    const items = suAdded.map((t) => trackLi(t, t.artist, true)).join('\n');
    sections.push(`<details class="group" data-group="suno-added" id="suno-added">\n`
      + `<summary class="ghead">suno — added <span class="count">(${plural(suAdded.length)})</span></summary>\n`
      + `<ul class="tracks">\n${items}\n</ul>\n</details>`);
  }
  const yt = tracks.filter((t) => t.source === 'youtube');
  if (yt.length) {
    const ytArtists = [...new Set(yt.map((t) => t.artist))].sort(cmpStr);
    const rows = ytArtists.map((a) => {
      const lst = lib.artistTracks.get(a)
        .filter((t) => t.source === 'youtube');
      return `<li class="artist-row" data-artist="${esc(a)}" data-source="youtube" data-slug="${lib.artistSlug.get(a)}" data-title="${esc(a.toLowerCase())}${searchAlias(a, (lib.artistTracks.get(a)[0] || {}).account)}" data-tracks="${esc(lst.map((t) => t.title.toLowerCase()).join(' '))}"><a href="/artist/${lib.artistSlug.get(a)}/">${esc(a)} <span class="count">(${plural(lst.length)})</span></a></li>`;
    }).join('\n');
    sections.push(`<details class="group" data-group="youtube" id="youtube">\n`
      + `<summary class="ghead">youtube <span class="count">(${plural(yt.length)})</span></summary>\n`
      + `<div id="yt-artists">\n<ul class="artist-rows">\n${rows}\n</ul>\n</div>\n</details>`);
  }
  const yin = tracks.filter((t) => t.source === 'yung-innanet');
  if (yin.length) {
    const items = yin.map(
      (t) => trackLi(t, t.artist + ' ' + (t.album || ''), true)).join('\n');
    sections.push(`<details class="group" data-group="yung-innanet" id="yung-innanet">\n`
      + `<summary class="ghead">yung innanet <span class="count">(${plural(yin.length)})</span></summary>\n`
      + `<ul class="tracks">\n${items}\n</ul>\n</details>`);
  }
  const stems = tracks.filter((t) => t.source === 'stems');
  if (stems.length) {
    const items = stems.map(
      (t) => trackLi(t, t.artist + ' ' + (t.album || ''), true)).join('\n');
    sections.push(`<details class="group" data-group="yung-innanet-instrumental-stems" id="yung-innanet-instrumental-stems">\n`
      + `<summary class="ghead">yung innanet instrumental stems <span class="count">(${plural(stems.length)})</span></summary>\n`
      + `<ul class="tracks">\n${items}\n</ul>\n</details>`);
  }
  const desc = "la.playa — oz's music library: soundcloud tracks, "
    + 'published suno tracks and yung innanet tracks, with year-end recaps.';
  return shellPage('la.playa', desc, SITE + '/', OG,
    TPL.headerMoreH1, `<main>\n${sections.join('')}\n</main>`);
}

function renderFiles(lib) {
  const items = lib.tracks.map((t) => trackLi(t,
    t.source === 'soundcloud' ? t.artist : t.artist + ' ' + t.source,
    true)).join('\n');
  return shellPage('files — la.playa',
    'every track in one flat list — tap one to play it here.',
    SITE + '/files/', OG, TPL.headerMore,
    `<h1>files<span class="accent">_</span></h1>\n<main>\n`
    + `<ul class="tracks">\n${items}\n</ul>\n</main>`);
}

function renderArtists(lib) {
  const rows = lib.artistNames.map((a) =>
    `<li data-title="${esc(a.toLowerCase())}"><a href="/artist/${lib.artistSlug.get(a)}/">${esc(a)}</a> `
    + `<span class="count">(${plural(lib.artistTracks.get(a).length)})</span></li>`
  ).join('\n');
  return shellPage('artists — la.playa',
    'every artist in the library, one page each.',
    SITE + '/artists/', OG, TPL.headerMore,
    `<h1>artists<span class="accent">_</span></h1>\n`
    + `<p class="sub">one page each.</p>\n`
    + `<ul class="artist-list">\n${rows}\n</ul>`);
}

function renderAlbums(lib) {
  const rows = lib.albumKeys.map((rec) =>
    `<li data-title="${esc((rec.album + ' ' + rec.artist).toLowerCase())}"><a href="/album/${rec.slug}/">${esc(rec.album)}</a> `
    + `<span class="artist">${esc(rec.artist)}</span> `
    + `<span class="count">(${plural(rec.tracks.length)})</span></li>`
  ).join('\n');
  return shellPage('albums — la.playa',
    'every album in the library, one page each.',
    SITE + '/albums/', OG, TPL.headerMore,
    `<h1>albums<span class="accent">_</span></h1>\n`
    + `<p class="sub">tracks with no album tag sit under their artist's Unknown Album.</p>\n`
    + `<ul class="album-list">\n${rows}\n</ul>`);
}

function renderArtist(lib, slug) {
  const artist = lib.artistBySlug.get(slug);
  if (!artist) return null;
  const lst = lib.artistTracks.get(artist);
  const items = lst.map((t) => trackLi(t, artist, true)).join('\n');
  return shellPage(`${artist} | la.playa`,
    `${artist} — ${lst.length} tracks on la.playa.`,
    `${SITE}/artist/${slug}/`, OG, TPL.headerMore,
    `<h1>${esc(artist)}</h1>\n<main>\n<ul class="tracks">\n${items}\n</ul>\n</main>`);
}

function renderAlbum(lib, slug) {
  const rec = lib.albumBySlug.get(slug);
  if (!rec) return null;
  const items = rec.tracks.map(
    (t) => trackLi(t, rec.album + ' ' + t.artist, true)).join('\n');
  const cover = (rec.tracks.find((t) => t.cover_url) || {}).cover_url;
  const coverImg = cover
    ? `<img class="album-cover" src="${esc(cover)}" alt="" />` : '';
  return shellPage(`${rec.album} — ${rec.artist} | la.playa`,
    `${rec.album} — ${rec.artist}. ${rec.tracks.length} tracks on la.playa.`,
    `${SITE}/album/${slug}/`, OG, TPL.headerMore,
    `<h1>${esc(rec.album)}</h1>\n<p class="sub">${esc(rec.artist)}</p>\n`
    + `${coverImg}\n<main>\n<ul class="tracks">\n${items}\n</ul>\n</main>`);
}

function renderTrack(lib, slug) {
  const t = lib.bySlug.get(slug);
  if (!t) return null;
  const tag = srcTag(t);
  const plLabel = { soundcloud: 'soundcloud permalink', suno: 'suno page',
    youtube: 'youtube page', 'yung-innanet': 'archive.org page' }[t.source];
  const albumBit = t.album ? ` &middot; album <b>${esc(t.album)}</b>` : '';
  const coverImg = t.cover_url
    ? `<p><img class="album-cover" src="${esc(t.cover_url)}" alt="" /></p>` : '';
  const sunoTag = t.suno_clip_id
    ? ` <a class="tag cyan" href="https://suno.com/song/${t.suno_clip_id}">on suno &nearr;</a>` : '';
  const prevLink = t.prev_slug
    ? `<a href="/track/${t.prev_slug}/">&larr; prev</a>`
    : '<span class="sub">&larr; prev</span>';
  const nextLink = t.next_slug
    ? `<a href="/track/${t.next_slug}/">next &rarr;</a>`
    : '<span class="sub">next &rarr;</span>';
  const lyricsHtml = t.lyrics
    ? `<section class="lyrics"><h2>lyrics</h2><pre>${esc(t.lyrics)}</pre></section>` : '';
  const delBtn = t.added
    ? ' &middot; <button id="jp-delete" type="button">delete</button>' : '';
  const desc = `${t.title} — ${t.artist}. ${dur(t.duration_ms)}. ${tag}.`;
  return head(`${t.title} — ${t.artist} | la.playa`, desc,
    `${SITE}/track/${t.slug}/`, OG)
    + `<body data-track-id="${esc(t.id)}" data-duration-ms="${t.duration_ms}">\n`
    + `${TPL.header}\n<h1>${esc(t.title)}</h1>\n${coverImg}\n`
    + `<p class="meta"><span class="tag">${esc(tag)}</span>${sunoTag} artist <b>${esc(t.artist)}</b>${albumBit} &middot; duration <b>${dur(t.duration_ms)}</b> &middot; <a href="${esc(t.permalink_url)}">${plLabel}</a></p>\n`
    + `<audio id="player" preload="metadata" crossorigin="anonymous" src="${esc(t.audio_url)}"></audio>\n`
    + `<div class="jp">\n<div class="jp-row"><button id="jp-play" type="button">play</button><span class="jp-time"><span id="jp-elapsed">0:00</span> / <span id="jp-total">${dur(t.duration_ms)}</span></span></div>\n`
    + `<input id="jp-seek" type="range" min="0" max="${Math.floor(t.duration_ms / 1000)}" step="1" value="0" aria-label="seek" />\n</div>\n`
    + `<p class="meta"><button id="jp-copy" type="button">copy link</button> &middot; <a href="${esc(t.audio_url)}">download / open the mp3 directly</a>${delBtn}</p>\n`
    + `${lyricsHtml}\n<div id="nowbar">\n<button id="pp" type="button">play</button>\n`
    + `<span class="np-title">${esc(t.title)} — ${esc(t.artist)}</span>\n`
    + `<span>${prevLink}</span>\n<span>${nextLink}</span>\n</div>\n`
    + `<script>window.__addService = ${JSON.stringify(TPL.addService)};</script>\n`
    + `<script src="/assets/event-outbox.js"></script>\n`
    + `<script src="/assets/player.js"></script>\n</body>\n</html>\n`;
}

function renderListen(lib, t, ogUrl) {
  const tag = srcTag(t);
  const coverImg = t.cover_url
    ? `<p><img class="album-cover" src="${esc(t.cover_url)}" alt="" /></p>` : '';
  const desc = `${t.title} — ${t.artist}. ${dur(t.duration_ms)}. ${tag}.`;
  return head(`${t.title} — ${t.artist} | la.playa`, desc, ogUrl,
    t.cover_url || OG)
    + `<body>\n${TPL.header}\n${TPL.filterInput}\n<main id="spa-content">\n`
    + `<p><a href="/">&larr; library</a></p>\n<h1>${esc(t.title)}</h1>\n`
    + `<p class="sub">${esc(t.artist)} &middot; ${dur(t.duration_ms)} &middot; ${esc(tag)}</p>\n`
    + `${coverImg}\n<ul class="tracks">\n${trackLi(t, '', true)}\n</ul>\n`
    + `<p><audio controls preload="metadata" src="${esc(t.audio_url)}"></audio></p>\n`
    + `<p class="meta"><button id="listen-copy" type="button">copy link</button> &middot; <button id="listen-short-copy" type="button">copy short link</button> &middot; <a href="/">back to the library</a></p>\n`
    + `</main>\n<script>window.__listenId = ${JSON.stringify(t.id)};</script>\n`
    + `${TPL.chrome}\n</body>\n</html>\n`;
}

function renderUuidRedirect(t, shortUrl) {
  const desc = `${t.title} — ${t.artist}. ${dur(t.duration_ms)}.`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${esc(t.title)} &mdash; ${esc(t.artist)} | la.playa</title>
<meta name="description" content="${esc(desc)}" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${esc(shortUrl)}" />
<meta property="og:site_name" content="la.playa" />
<meta property="og:title" content="${esc(t.title)} &mdash; ${esc(t.artist)} | la.playa" />
<meta property="og:description" content="${esc(desc)}" />
<meta property="og:image" content="${esc(t.cover_url || OG)}" />
<meta http-equiv="refresh" content="0; url=${esc(shortUrl)}" />
<link rel="canonical" href="${esc(shortUrl)}" />
</head>
<body>
<p>this link moved &mdash; <a href="${esc(shortUrl)}">continue to the track</a></p>
<script>location.replace(${JSON.stringify(shortUrl)});</script>
</body>
</html>
`;
}

function notFound() {
  return {
    status: 404,
    contentType: 'text/html; charset=utf-8',
    body: head('not found — la.playa', 'no such track, artist, or album.',
      SITE + '/', OG)
      + `<body>\n${TPL.header}\n<main>\n<h1>not found</h1>\n`
      + `<p class="sub">no such track, artist, or album. `
      + `<a href="/">back to the library</a></p>\n</main>\n</body>\n</html>\n`,
  };
}

// /data.json as a chunk stream (wave 3 cap work): byte-identical
// to JSON.stringify(tracks, null, 1) + '\n', but no whole-body
// string ever exists — each track stringifies and leaves. the
// old render stringified 4.2mb per request and V8 kept the pages.
function* dataJsonChunks(tracks) {
  if (!tracks.length) { yield '[]\n'; return; }
  yield '[\n';
  for (let i = 0; i < tracks.length; i++) {
    const body = JSON.stringify(tracks[i], null, 1)
      .replace(/\n/g, '\n ');
    yield (i ? ',\n' : '') + ' ' + body;
  }
  yield '\n]\n';
}

async function writeDataJson(res, lib) {
  for (const chunk of dataJsonChunks(lib.tracks)) {
    if (res.write(chunk) === false && res.once) {
      await new Promise((resolve) => res.once('drain', resolve));
    }
  }
  res.end();
}

// library search over the precomputed haystacks (buildIndexes).
function searchLibrary(lib, q, limit) {
  const query = String(q || '').toLowerCase().trim();
  const hits = [];
  for (let i = 0; i < lib.tracks.length; i++) {
    if (!query || lib.haystacks[i].includes(query)) {
      hits.push(lib.tracks[i]);
    }
  }
  return { total: hits.length, tracks: hits.slice(0, limit) };
}

/**
 * Render one ssr url. pathname is the public path (/, /track/<slug>/,
 * /listen/<id>/, /data.json, ...). returns {status, contentType, body}.
 * used by the vercel handler below and by tools/preview-server.py.
 */
async function renderPage(pathname) {
  const lib = await getLibrary();
  const html = (body) => body == null ? notFound() : {
    status: 200, contentType: 'text/html; charset=utf-8', body,
  };
  const seg = pathname.split('/').filter(Boolean)
    .map((s) => { try { return decodeURIComponent(s); } catch (e) { return s; } });
  if (seg.length === 0) return html(renderIndex(lib));
  if (seg.length === 1) {
    if (seg[0] === 'files') return html(renderFiles(lib));
    if (seg[0] === 'artists') return html(renderArtists(lib));
    if (seg[0] === 'albums') return html(renderAlbums(lib));
    if (seg[0] === 'data.json') {
      // joined only for renderPage callers (preview tool, tests);
      // http surfaces stream via writeDataJson.
      return { status: 200, contentType: 'application/json; charset=utf-8',
        body: [...dataJsonChunks(lib.tracks)].join('') };
    }
    return notFound();
  }
  if (seg.length === 2) {
    const [kind, key] = seg;
    if (kind === 'artist') return html(renderArtist(lib, key));
    if (kind === 'album') return html(renderAlbum(lib, key));
    if (kind === 'track') return html(renderTrack(lib, key));
    if (kind === 'listen') {
      const byId = lib.byId.get(key);
      if (byId) return html(renderListen(lib, byId, `${SITE}/listen/${byId.id}/`));
      const byShort = lib.byShort.get(key);
      if (byShort) {
        return html(renderListen(lib, byShort,
          `${SITE}/listen/${byShort.short_id}/`));
      }
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        .test(key)) {
        if (!lib.uuidMap) {
          lib.uuidMap = new Map(lib.tracks.map(
            (t) => [uuidAliasFor(t.id), t]));
        }
        const t = lib.uuidMap.get(key.toLowerCase());
        if (t) {
          return html(renderUuidRedirect(t, `${SITE}/listen/${t.short_id}/`));
        }
      }
      return notFound();
    }
  }
  return notFound();
}

module.exports = async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ ok: false, error: 'method not allowed' });
  }
  // public path rides the rewrite: ?page=track&slug=... (vercel.json),
  // or ?path=/track/... when called directly.
  const q = req.query || {};
  let pathname = typeof q.path === 'string' ? q.path : null;
  if (!pathname) {
    const page = typeof q.page === 'string' ? q.page : '';
    const key = typeof q.slug === 'string' ? q.slug
      : (typeof q.id === 'string' ? q.id : '');
    pathname = page === 'index' ? '/'
      : page === 'data' ? '/data.json'
      : '/' + page + (key ? '/' + key : '') + '/';
  }
  if (pathname === '/data.json' && typeof res.write === 'function') {
    const lib = await getLibrary();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control',
      'public, s-maxage=60, stale-while-revalidate=3600');
    res.statusCode = 200;
    if (req.method === 'HEAD') return res.end();
    return writeDataJson(res, lib);
  }
  const r = await renderPage(pathname);
  res.setHeader('Content-Type', r.contentType);
  res.setHeader('Cache-Control', r.status === 200
    ? 'public, s-maxage=60, stale-while-revalidate=3600'
    : 'public, s-maxage=60');
  return res.status(r.status).send(req.method === 'HEAD' ? '' : r.body);
};

module.exports.renderPage = renderPage;
module.exports.getLibrary = getLibrary;
module.exports.dataJsonChunks = dataJsonChunks;
module.exports.writeDataJson = writeDataJson;
module.exports.searchLibrary = searchLibrary;
module.exports._internals = { esc, dur, slugify, shortIdFor, uuidAliasFor,
  transformAdded, assemble, buildIndexes, trackLi, renameArtist,
  searchAlias, applyDelta, addedMapFromEntries, entryFromTrack,
  _syncState: () => syncState,
  _setSyncState: (v) => { syncState = v; } };
