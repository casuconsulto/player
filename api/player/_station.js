// api/player/_station.js — la.playa radio station state machine +
// server-side dj announcer (oz dec 17 2026 ~00:51 cst, building the
// announce layer specced dec 16 in docs/radio-stream.md).
//
// the shape oz asked for: a skip in the local player is NOT realtime
// in stream mode. the controller sends a queue-next intent here; the
// station ducks the current track in the radio stream, a tts voice
// announces the next track over the duck, the next track crossfades
// in under/after the voice, and only when the switch completes does
// the station advertise the new current track (GET /player/radio.json)
// so the controller updates its local display/playback then. every
// listener hears the same announce because it is mixed server-side
// into radio.mp3 (one shared transition segment, built once here,
// spliced into each listener at the elapsed offset — radio joins
// mid-announce like radio joins mid-song).
//
// states: playing -> announcing (duck + voice; includes the segment
// build, "preparing") -> crossfading (next fading in) -> playing
// (current = next). natural track boundaries take the same path when
// the heartbeat carries next_track_id and the remaining time fits the
// announce lead; repeat-one never announces.
//
// audio: decode -> mix -> re-encode ONLY for the transition segment
// (ffmpeg: current tail ducked by a volume envelope, flite tts voice
// delayed over it, next head faded in, amix, libmp3lame 128k). the
// rest of the stream stays today's byte passthrough. capability is
// detected (ffmpeg + flite filter); no ffmpeg / no flite /
// PLAYER_RADIO_ANNOUNCE=0 / any build failure degrades to exactly
// today's stream — music untouched, hard splice, and the controller
// is told to fall back to an immediate local skip. announce is
// garnish; it must never take the station off air.
//
// tts is generated ahead when the next track becomes known (heartbeat
// next_track_id) and cached by track id + text + voice, so a skip
// usually only pays the segment build. flite synthesizes at roughly
// realtime, which is why ahead-generation matters.
'use strict';

const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const lib = require('./_lib');
const META = require('./_meta');

const STATION_KEY = 'player:station:oz';
const SEGMENT_BPS = 16000; // 128 kbps, matches silence frames
const PACING_MS = 500; // streamer write slice / buffer allowance
const TTS_CACHE_CAP = 32;

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, v));
}

function config() {
  const voice = String(process.env.PLAYER_RADIO_VOICE || 'slt');
  return {
    // kill switch: PLAYER_RADIO_ANNOUNCE=0 returns the stream to
    // plain passthrough without a deploy (spec requirement).
    announceEnv: process.env.PLAYER_RADIO_ANNOUNCE !== '0',
    voice: /^[a-z0-9_-]{1,32}$/i.test(voice) ? voice : 'slt',
    duckGain: clamp(process.env.PLAYER_RADIO_DUCK, 0.05, 0.8, 0.3),
    crossfadeMs: Math.round(clamp(
      process.env.PLAYER_RADIO_CROSSFADE_MS, 500, 6000, 2500)),
    leadInMs: Math.round(clamp(
      process.env.PLAYER_RADIO_LEAD_IN_MS, 0, 3000, 600)),
    template: process.env.PLAYER_RADIO_TEMPLATE || 'up next, {title} by {artist}',
  };
}

// speech-sanitize metadata: brackets/feat credits/all-caps shouting
// read badly. keep it simple and predictable.
function sanitizeSpeech(value) {
  let s = String(value || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(feat\.?|ft\.?|featuring)\b.*$/i, ' ')
    .replace(/[_*~`#<>|\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (s && s === s.toUpperCase() && /[A-Z]/.test(s)) s = s.toLowerCase();
  return s;
}

function announceText(next, template) {
  const title = sanitizeSpeech(next && next.title) || 'the next track';
  const artist = sanitizeSpeech(next && next.artist);
  let text = String(template || 'up next, {title} by {artist}')
    .replace('{title}', title)
    .replace('{artist}', artist);
  if (!artist) text = text.replace(/\s+by\s*$/, '').replace(/\s+by\s+(?=[,.!?]|$)/, '');
  return text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

// flite filter-arg escaping: backslash, quote, colon, comma and
// brackets are filtergraph syntax.
function escapeFliteText(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    .replace(/:/g, '\\:').replace(/,/g, '\\,')
    .replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/;/g, '\\;');
}

function cleanTrack(input) {
  if (!input || typeof input.track_id !== 'string') return null;
  const id = input.track_id.trim();
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) return null;
  const meta = META[id] || {};
  const clean = (v, fb) => (typeof v === 'string' && v.trim()
    ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
    : (fb || ''));
  const artist = clean(input.artist, meta.artist);
  return {
    track_id: id,
    title: clean(input.title, meta.title) || id,
    // display renames: 888hgc announces/shows as hgc (oz dec 17),
    // ozmos as ożmøs (oz dec 18, canonical display name)
    artist: artist === '888hgc' ? 'hgc'
      : artist === 'ozmos' ? 'ożmøs' : artist,
    duration_s: clamp(input.duration_s || input.duration
      || (meta.duration_ms ? meta.duration_ms / 1000 : 0), 0, 86400, 0),
  };
}

async function resolveAudio(track) {
  if (!track) return null;
  const meta = META[track.track_id];
  if (meta && meta.audio_url) {
    return {
      url: meta.audio_url,
      durationS: meta.duration_ms ? meta.duration_ms / 1000 : track.duration_s || 0,
    };
  }
  try {
    const ssr = require('./_ssr');
    const library = await ssr.getLibrary();
    const t = library.byId.get(track.track_id);
    if (t && t.audio_url) {
      return { url: t.audio_url, durationS: t.duration_ms ? t.duration_ms / 1000 : 0 };
    }
  } catch (e) { /* unresolvable: caller falls back */ }
  return null;
}

// run ffmpeg, collect stdout (mp3 bytes), optional pipe:3 input.
// rejects on nonzero exit / timeout / empty output; stderr tail is
// kept for the error record (never a credential: urls are public
// audio urls, text is track metadata).
function runFfmpeg(args, inputBuffer, timeoutMs) {
  const inputs = Array.isArray(inputBuffer) ? inputBuffer
    : (inputBuffer ? [inputBuffer] : []);
  return new Promise((resolve, reject) => {
    const proc = spawn(process.env.PLAYER_FFMPEG || 'ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe', ...inputs.map(() => 'pipe')],
    });
    const out = [];
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (e) { /* gone */ }
      if (!settled) { settled = true; reject(new Error('ffmpeg timeout')); }
    }, timeoutMs || 20000);
    if (timer.unref) timer.unref();
    proc.stdout.on('data', (d) => out.push(d));
    proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    // ffmpeg stops reading pipe inputs once -t is satisfied; the
    // resulting EPIPE/ECONNRESET on our write side must never crash
    // the api service (observed dec 17 2026 local e2e).
    proc.stdout.on('error', () => {});
    proc.stderr.on('error', () => {});
    proc.stdio.slice(3).forEach((pipe) => pipe.on('error', () => {}));
    proc.on('error', (e) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(e); }
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const buf = Buffer.concat(out);
      if (code !== 0 || buf.length < 1024) {
        reject(new Error('ffmpeg exit ' + code + ': '
          + err.trim().split('\n').slice(-2).join(' ').slice(0, 300)));
      } else resolve(buf);
    });
    inputs.forEach((buf, i) => {
      if (buf) proc.stdio[3 + i].end(buf);
      else proc.stdio[3 + i].end();
    });
  });
}

async function defaultGenerateTts(text, voice) {
  const buf = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i',
    "flite=text='" + escapeFliteText(text) + "':voice=" + voice,
    '-ar', '44100', '-ac', '2',
    '-f', 'mp3', '-b:a', '128k', 'pipe:1',
  ], [], 30000);
  // 128 kbps cbr: duration from bytes (encoder delay ~50ms, ignored).
  return { buffer: buf, durationS: clamp(buf.length / SEGMENT_BPS, 0.5, 15, 3) };
}

// byte-range slice of a track mp3 (same average-bitrate math as the
// radio splice): ffmpeg http-seeking these urls costs seconds of
// probing/range round trips; fetching the exact slice in parallel
// and piping it in is several times faster (measured dec 17 2026:
// 7.3s url-input build vs ~2s slices). null on any failure; the
// caller falls back to url inputs.
const sizeCache = new Map(); // url -> bytes, LRU-capped below
const SIZE_CACHE_CAP = 512;
const nextSliceCache = new Map(); // track_id -> Promise<Buffer|null>
// prefetch the next track's head slice when it becomes known, so a
// skip only pays the current-tail slice + encode.
function prefetchNextSlice(track, crossfadeMs) {
  if (!track || nextSliceCache.has(track.track_id)) return;
  const p = resolveAudio(track)
    .then((audio) => (audio
      ? fetchSlice(audio, 0, crossfadeMs / 1000, 256 * 1024) : null))
    .catch(() => null);
  nextSliceCache.set(track.track_id, p);
  while (nextSliceCache.size > 8) {
    nextSliceCache.delete(nextSliceCache.keys().next().value);
  }
}
async function fetchSlice(audio, offsetS, durS, extraBytes) {
  if (!audio || !audio.url) return null;
  try {
    let size = sizeCache.get(audio.url) || 0;
    if (!size) {
      const head = await fetch(audio.url, {
        method: 'HEAD', signal: AbortSignal.timeout(6000),
      });
      size = Number(head.headers.get('content-length')) || 0;
      if (size) {
        sizeCache.set(audio.url, size);
        while (sizeCache.size > SIZE_CACHE_CAP) {
          sizeCache.delete(sizeCache.keys().next().value);
        }
      }
    }
    const dur = audio.durationS || 0;
    const bps = size && dur > 0
      ? Math.min(64000, Math.max(8000, size / dur)) : 32000;
    const start = size && dur > 0
      ? Math.min(size - 1, Math.floor(size * Math.min(offsetS, dur) / dur)) : 0;
    const want = Math.floor((durS + 1.5) * bps) + (extraBytes || 0);
    const end = size ? Math.min(size - 1, start + want) : start + want;
    const resp = await fetch(audio.url, {
      headers: { Range: 'bytes=' + start + '-' + end },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    let buf = Buffer.from(await resp.arrayBuffer());
    if (resp.status === 200 && start > 0) buf = buf.subarray(start);
    return buf.length > 4096 ? buf : null;
  } catch (e) { return null; }
}

// one shared transition segment: ducked current tail + voice +
// crossfading next head, decode-mix-encode at 128k. fromAudio may be
// null (local file current: announce over silence, next still
// crossfades in). any failure rejects; caller falls back.
async function defaultBuildSegment(opts) {
  const lead = opts.leadInMs / 1000;
  const xf = opts.crossfadeMs / 1000;
  const ttsDur = opts.tts.durationS;
  const annEnd = lead + ttsDur;
  const seg = annEnd + xf;
  const duck = opts.duckGain;
  const [curSlice, nextSlice] = await Promise.all([
    opts.fromAudio
      ? fetchSlice(opts.fromAudio, opts.fromPosS || 0, seg, 0)
      : Promise.resolve(null),
    (opts.toTrackId && nextSliceCache.get(opts.toTrackId))
      || fetchSlice(opts.toAudio, 0, xf, 256 * 1024),
  ]);
  const args = ['-hide_banner', '-loglevel', 'error'];
  const pipes = [opts.tts.buffer]; // pipe:3
  if (curSlice) {
    pipes.push(curSlice);
    args.push('-t', String(seg), '-f', 'mp3', '-i', 'pipe:' + (2 + pipes.length));
  } else if (opts.fromAudio && opts.fromAudio.url) {
    args.push('-ss', String(Math.max(0, opts.fromPosS || 0)),
      '-t', String(seg), '-i', opts.fromAudio.url);
  } else {
    args.push('-t', String(seg), '-f', 'lavfi',
      '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  }
  if (nextSlice) {
    pipes.push(nextSlice);
    args.push('-t', String(xf), '-f', 'mp3', '-i', 'pipe:' + (2 + pipes.length));
  } else {
    args.push('-t', String(xf), '-i', opts.toAudio.url);
  }
  args.push('-f', 'mp3', '-i', 'pipe:3');
  const duckExpr = "volume='if(lt(t," + lead + "),1,"
    + 'if(lt(t,' + (lead + 0.3) + '),1-(1-' + duck + ')*(t-' + lead + ')/0.3,'
    + 'if(lt(t,' + annEnd + '),' + duck + ','
    + duck + '*max(0,1-(t-' + annEnd + ')/' + xf + '))))\':eval=frame';
  const fmt = 'aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo';
  const fc = '[0:a]' + fmt + ',atrim=0:' + seg + ',apad=whole_dur=' + seg
    + ',' + duckExpr + '[cur];'
    + '[1:a]' + fmt + ',atrim=0:' + xf + ',apad=whole_dur=' + seg
    + ',adelay=' + Math.round(annEnd * 1000) + '|' + Math.round(annEnd * 1000)
    + ',afade=t=in:st=' + annEnd + ':d=' + xf + '[nxt];'
    + '[2:a]' + fmt + ',adelay=' + Math.round(lead * 1000) + '|'
    + Math.round(lead * 1000) + ',apad=whole_dur=' + seg + ',volume=1.4[vox];'
    + '[cur][nxt][vox]amix=inputs=3:duration=first:dropout_transition=0'
    + ':normalize=0,alimiter=limit=0.95,atrim=0:' + seg + '[out]';
  args.push('-filter_complex', fc, '-map', '[out]',
    '-f', 'mp3', '-b:a', '128k', 'pipe:1');
  const buffer = await runFfmpeg(args, pipes, 25000);
  return { buffer, durationS: seg };
}

let capabilityCache = null;
function detectCapability() {
  if (capabilityCache) return capabilityCache;
  let ffmpeg = false;
  let flite = false;
  try {
    const r = spawnSync(process.env.PLAYER_FFMPEG || 'ffmpeg',
      ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 5000 });
    const out = String(r.stdout || '') + String(r.stderr || '');
    ffmpeg = r.status === 0;
    flite = /\bflite\b/.test(out) && /\bamix\b/.test(out);
  } catch (e) { /* passthrough fallback */ }
  capabilityCache = { ffmpeg, flite };
  return capabilityCache;
}

function createStation(deps) {
  deps = deps || {};
  const now = deps.now || (() => Date.now());
  const generateTts = deps.generateTts || defaultGenerateTts;
  const buildSegment = deps.buildSegment || defaultBuildSegment;
  const resolve = deps.resolveAudio || resolveAudio;
  const capability = deps.capability || detectCapability;
  const cfg = () => ({ ...config(), ...(deps.config || {}) });

  const S = {
    seq: 0,
    current: null, // cleanTrack + {started_at, position_base_s, position_at_ms}
    next: null, // cleanTrack known from heartbeat/intent
    heartbeat: null, // last observed oz heartbeat state (raw)
    transition: null, // active or recently completed (segment kept briefly)
    lastSwitch: null, // {id,status,from_track_id,to_track_id,completed_at,error?}
    lastBuildMs: null,
    boundaryKey: null, // started_at+track a boundary announce fired for
    history: [], // previous currents, for action:'prev' intents
    queue: [], // station queue (oz dec 17): queue-add/playlist
    owned: false, // station clock owns playback (stream mode:
    // heartbeat suppressed, so position/boundary run off
    // S.current, not a stale/paused heartbeat -- dec 17 no-sound)
    switchCount: 0, // completed switches; radio.json switch_id
    lastError: null,
    timers: [],
  };
  const ttsCache = new Map(); // key -> {buffer,durationS,text,voice}
  const ttsPending = new Map();

  function enabled() {
    const c = cfg();
    const cap = capability();
    return Boolean(c.announceEnv && cap.ffmpeg && cap.flite && !process.env.VERCEL);
  }

  function persist() {
    if (!lib.kvConfigured()) return;
    try {
      lib.kv('SET', STATION_KEY, JSON.stringify(snapshot()))
        .catch(() => {});
    } catch (e) { /* snapshot is advisory */ }
  }

  function clearTimers() {
    S.timers.forEach(clearTimeout);
    S.timers = [];
  }
  function later(ms, fn) {
    const t = setTimeout(fn, Math.max(0, ms));
    if (t.unref) t.unref();
    S.timers.push(t);
  }

  function ttsKey(next, text, voice) {
    return next.track_id + '|' + voice + '|'
      + crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
  }

  // generate (or fetch cached) announce audio for a next track.
  // ahead-generation and skip-time generation share this path.
  async function ensureTts(next) {
    const c = cfg();
    const text = announceText(next, c.template);
    const key = ttsKey(next, text, c.voice);
    if (ttsCache.has(key)) return { ...ttsCache.get(key), cached: true };
    if (ttsPending.has(key)) return ttsPending.get(key);
    const p = (async () => {
      const r = await generateTts(text, c.voice);
      const entry = {
        buffer: r.buffer, durationS: r.durationS, text, voice: c.voice,
      };
      ttsCache.set(key, entry);
      while (ttsCache.size > TTS_CACHE_CAP) {
        ttsCache.delete(ttsCache.keys().next().value);
      }
      return { ...entry, cached: false };
    })();
    ttsPending.set(key, p);
    try { return await p; } finally { ttsPending.delete(key); }
  }

  function generateAhead(next) {
    if (!next || !enabled()) return;
    ensureTts(next).catch(() => { /* failure = no announce, later */ });
    if (!deps.resolveAudio) prefetchNextSlice(next, cfg().crossfadeMs);
  }

  // queue adoption (oz dec 17): intents may carry the controller's
  // full local queue as flat fields queue_tracks (track objects)
  // + queue_index (position of the track that is/will be current
  // after the intent; -1 = before the first / empty). the station
  // adopts it wholesale — history = tracks before index, queue =
  // tracks after, next = queue head — so jumps/edits/clear/add in
  // stream mode match the local queue instead of the station only
  // knowing current+next. absent fields = no adoption; an explicit
  // empty/short queue_tracks IS a clear and adopts as such.
  function parseQueueState(intent) {
    if (!intent || !Array.isArray(intent.queue_tracks)) return null;
    const tracks = intent.queue_tracks.slice(0, 500)
      .map((t) => cleanTrack(typeof t === 'string' ? { track_id: t } : t))
      .filter(Boolean);
    let index = Number.isInteger(intent.queue_index)
      ? intent.queue_index : -1;
    if (!Number.isInteger(intent.queue_index) && tracks.length) {
      const curAt = S.current
        ? tracks.findIndex((t) => t.track_id === S.current.track_id) : -1;
      index = curAt >= 0 ? curAt : 0;
    }
    index = Math.max(-1, Math.min(index, tracks.length - 1));
    return { tracks, index };
  }

  // adopt relative to targetId when given (switch intents):
  // queue_index should point at the target; if it doesn't, find
  // the target in the tracks; if it isn't there, ignore the
  // queue state entirely (never adopt a queue that doesn't
  // contain where we're switching to).
  function adoptQueueState(qs, targetId) {
    if (!qs) return false;
    let index = qs.index;
    if (targetId) {
      if (!qs.tracks[index] || qs.tracks[index].track_id !== targetId) {
        index = qs.tracks.findIndex((t) => t.track_id === targetId);
        if (index < 0) return false;
      }
    }
    index = Math.max(-1, Math.min(index, qs.tracks.length - 1));
    S.history = qs.tracks.slice(0, Math.max(index, 0));
    S.queue = qs.tracks.slice(index + 1);
    S.next = S.queue[0] || null;
    if (S.next) generateAhead(S.next);
    S.seq += 1;
    persist();
    return true;
  }

  function phaseAt(nowMs) {
    const tr = S.transition;
    if (!tr || tr.status !== 'active') return 'playing';
    if (nowMs >= tr.switchCompleteAtMs) return 'playing';
    if (tr.segmentReadyAtMs && nowMs >= tr.crossfadeStartAtMs) {
      return 'crossfading';
    }
    return 'announcing';
  }

  function completeTransition() {
    const tr = S.transition;
    if (!tr || tr.status !== 'active') return;
    tr.status = 'completed';
    S.switchCount += 1;
    if (!tr.adoptedQueue && tr.from
        && tr.from.track_id !== tr.to.track_id) {
      // adopted queue: history already is the local queue's
      // before-target slice — pushing `from` again would double it.
      S.history.push(tr.from);
      if (S.history.length > 20) S.history.shift();
    }
    S.owned = true;
    S.current = {
      ...tr.to,
      started_at: new Date(tr.crossfadeStartAtMs).toISOString(),
      position_base_s: cfg().crossfadeMs / 1000,
      position_at_ms: tr.switchCompleteAtMs,
    };
    if (S.next && S.next.track_id === tr.to.track_id) S.next = null;
    if (S.queue.length && S.queue[0].track_id === tr.to.track_id) {
      S.queue.shift();
    }
    S.next = S.queue[0]
      || (S.next && S.next.track_id !== tr.to.track_id ? S.next : null);
    if (S.next) generateAhead(S.next);
    S.lastSwitch = {
      id: tr.id, status: 'completed', reason: tr.reason,
      from_track_id: tr.from ? tr.from.track_id : null,
      to_track_id: tr.to.track_id,
      completed_at: new Date(tr.switchCompleteAtMs).toISOString(),
      announce_text: tr.announceText,
    };
    S.seq += 1;
    clearTimers();
    // keep the segment briefly for listeners splicing late; the
    // snapshot stops advertising the transition immediately.
    later(15000, () => {
      if (S.transition === tr) S.transition = null;
    });
    persist();
  }

  function failTransition(tr, error) {
    if (S.transition !== tr || tr.status !== 'active') return;
    tr.status = 'failed';
    tr.error = String(error && error.message || error || 'announce failed')
      .slice(0, 300);
    S.lastSwitch = {
      id: tr.id, status: 'failed', reason: tr.reason,
      from_track_id: tr.from ? tr.from.track_id : null,
      to_track_id: tr.to.track_id,
      completed_at: new Date(now()).toISOString(),
      error: tr.error,
    };
    S.transition = null;
    S.seq += 1;
    clearTimers();
    persist();
  }

  // the queue-next intent. returns {status, body}: 202 accepted
  // (transition building/announcing; poll radio.json for completion),
  // 409 a transition is already running / stale intent, 503 station
  // cannot announce (controller falls back to a local skip at once).
  async function requestNext(intent) {
    // controller contract (dec 17 2026): action next|prev|play-track
    // with no explicit next track — resolve from station knowledge:
    // next = heartbeat next_track_id, prev = station history,
    // play-track = track_id. explicit next_track_id (queue-next
    // command / dj client) wins over action resolution.
    // station queue (oz dec 17, 2026): stream-mode queue add /
    // play artist. queue-add appends (no switch), queue-next
    // inserts at front, playlist replaces queue and switches to
    // its first track. tracks: [{track_id,title,artist,
    // duration_s}] or bare ids.
    // queue adoption (oz dec 17): flat queue_tracks + queue_index
    // on any intent (see parseQueueState). queue-sync adopts
    // without switching (entering stream mode, queue edits/clear).
    // queue-add/queue-next with queue_tracks: adoption replaces
    // append/unshift (the local queue already includes the added
    // tracks; queue_index = current index) so nothing doubles.
    // switch intents: adoption is relative to the target and is
    // deferred until the switch is known acceptable (enabled, no
    // transition running, audio resolvable) — a refused switch
    // must not move the station queue past a track that never
    // became current.
    const queueState = parseQueueState(intent);
    let pendingAdopt = null; // {qs, targetId} for switch intents
    if (intent && intent.action === 'queue-sync') {
      if (!queueState) {
        return { status: 400, body: { ok: false,
          error: 'queue_tracks required for queue-sync' } };
      }
      adoptQueueState(queueState, null);
      return { status: 202, body: { ok: true, accepted: true,
        synced: true, queue_total: S.queue.length,
        station: snapshot() } };
    }
    if (intent && ['queue-add', 'queue-next', 'playlist']
      .includes(intent.action)) {
      const raw = Array.isArray(intent.tracks) ? intent.tracks
        : (intent.track ? [intent.track] : []);
      const tracks = raw.map((t) => cleanTrack(
        typeof t === 'string' ? { track_id: t } : t)).filter(Boolean)
        .slice(0, 500);
      if (!tracks.length && !(queueState && intent.action !== 'playlist')) {
        return { status: 400, body: { ok: false,
          error: 'no valid tracks for ' + intent.action } };
      }
      if (intent.action === 'queue-add' || intent.action === 'queue-next') {
        if (queueState) {
          adoptQueueState(queueState, null);
        } else if (intent.action === 'queue-add') {
          S.queue.push(...tracks);
          S.next = S.queue[0] || S.next;
          if (S.next) generateAhead(S.next);
          S.seq += 1; persist();
        } else {
          S.queue.unshift(...tracks);
          S.next = S.queue[0];
          generateAhead(S.next);
          S.seq += 1; persist();
        }
        return { status: 202, body: { ok: true, accepted: true,
          queued: tracks.length, queue_total: S.queue.length,
          station: snapshot() } };
      }
      // playlist: switch to first track; queue is the adopted
      // local queue when carried, else the rest of the playlist.
      if (queueState) {
        pendingAdopt = { qs: queueState, targetId: tracks[0].track_id };
      } else {
        S.queue = tracks.slice(1);
      }
      intent = { ...intent, action: 'play-track',
        next_track_id: tracks[0].track_id,
        next_title: tracks[0].title,
        next_artist: tracks[0].artist,
        next_duration_s: tracks[0].duration_s, reason: 'queue-next' };
    }
    if (intent && intent.action && !intent.next_track_id) {
      // queue_tracks target: queue_index points at the track
      // that will be current (next/prev/jump target).
      const qsTarget = queueState
        ? queueState.tracks[queueState.index] : null;
      if (intent.action === 'play-track') {
        if (!intent.track_id) {
          return { status: 400, body: { ok: false, error: 'track_id required for play-track' } };
        }
        if (queueState) {
          pendingAdopt = { qs: queueState, targetId: intent.track_id };
        }
        intent = { ...intent, next_track_id: intent.track_id,
          next_title: intent.title, next_artist: intent.artist,
          next_duration_s: intent.duration_s, reason: 'queue-next' };
      } else if (intent.action === 'next' || intent.action === 'prev') {
        let target = qsTarget;
        if (!target && intent.action === 'next') {
          if (S.queue.length) S.next = S.queue[0];
          target = S.next;
          if (!target) {
            return { status: 409, body: {
              ok: false,
              error: 'next track unknown: heartbeat carries no next_track_id',
              station: snapshot(),
            } };
          }
        }
        if (!target && intent.action === 'prev') {
          target = [...S.history].reverse().find((t) => t
            && (!S.current || t.track_id !== S.current.track_id));
          if (!target) {
            return { status: 409, body: {
              ok: false, error: 'no previous track in station history',
              station: snapshot(),
            } };
          }
        }
        if (queueState) {
          pendingAdopt = { qs: queueState, targetId: target.track_id };
        }
        intent = { ...intent, next_track_id: target.track_id,
          next_title: target.title, next_artist: target.artist,
          next_duration_s: target.duration_s,
          reason: intent.action === 'next' ? 'skip' : 'queue-next' };
      } else {
        return { status: 400, body: { ok: false, error: 'unknown action' } };
      }
    }
    if (queueState && !pendingAdopt && intent
        && (intent.next_track_id || intent.track_id)) {
      // explicit-target intent (dj client / desktop jump) with a
      // local queue attached: adopt relative to that target.
      pendingAdopt = { qs: queueState,
        targetId: intent.next_track_id || intent.track_id };
    }
    const to = cleanTrack({
      track_id: intent && (intent.next_track_id || intent.track_id),
      title: intent && intent.next_title || intent && intent.title,
      artist: intent && intent.next_artist || intent && intent.artist,
      duration_s: intent && intent.next_duration_s,
    });
    if (!to) return { status: 400, body: { ok: false, error: 'bad next_track_id' } };
    if (!enabled()) {
      return {
        status: 503,
        body: {
          ok: false, fallback: 'local',
          error: 'announcer unavailable (capability or kill switch)',
          station: snapshot(),
        },
      };
    }
    const nowMs = now();
    if (S.transition && S.transition.status === 'active'
        && nowMs < S.transition.switchCompleteAtMs) {
      return {
        status: 409,
        body: { ok: false, error: 'transition in progress', station: snapshot() },
      };
    }
    const hb = S.heartbeat;
    // owned (stream) mode: the station clock's current is truth;
    // the heartbeat is stale/suppressed and must not name `from`
    // (it still says the pre-switch track, which made snapshot
    // current lie during the next transition).
    const fromId = (intent && intent.current_track_id)
      || (S.owned && S.current ? S.current.track_id
        : ((hb && hb.track_id) || (S.current && S.current.track_id)));
    const fromSrc = S.current && S.current.track_id === fromId
      ? S.current : (hb && hb.track_id === fromId ? hb : null);
    const from = cleanTrack({
      track_id: fromId,
      title: fromSrc && fromSrc.title, artist: fromSrc && fromSrc.artist,
      duration_s: fromSrc && (fromSrc.duration_s || fromSrc.duration),
    });
    if (intent && intent.current_track_id && hb && hb.track_id
        && intent.current_track_id !== hb.track_id
        && !(S.current && S.current.track_id === intent.current_track_id)) {
      return {
        status: 409,
        body: { ok: false, error: 'stale intent: current track moved', station: snapshot() },
      };
    }
    const toAudio = await resolve(to).catch(() => null);
    if (!toAudio || !toAudio.url) {
      return {
        status: 503,
        body: {
          ok: false, fallback: 'local',
          error: 'next track audio unresolvable for radio',
          station: snapshot(),
        },
      };
    }
    const fromAudio = from ? await resolve(from).catch(() => null) : null;
    let fromPosS = clamp(intent && intent.position_s, 0, 86400, NaN);
    if (!Number.isFinite(fromPosS)) {
      fromPosS = S.owned && S.current
        && (!from || from.track_id === S.current.track_id)
        ? ownedPos(nowMs)
        : (hb ? effectivePos(hb, nowMs) : 0);
    }
    // switch is acceptable: adopt the controller's queue
    // relative to the target before the transition starts.
    const adoptedQueue = pendingAdopt
      ? adoptQueueState(pendingAdopt.qs, pendingAdopt.targetId) : false;
    const c = cfg();
    const text = announceText(to, c.template);
    const cached = ttsCache.has(ttsKey(to, text, c.voice));
    // estimated timeline until the segment is ready and times are
    // finalized; controllers treat switch_complete_at as advisory
    // until segment_ready, completion is the phase/seq change.
    const estTtsS = cached ? ttsCache.get(ttsKey(to, text, c.voice)).durationS : 3.5;
    const estBuildMs = cached ? 1500 : Math.round(estTtsS * 1000) + 1500;
    const tr = {
      id: crypto.randomBytes(8).toString('hex'),
      status: 'active',
      action: (intent && intent.action) || 'next',
      origin: (intent && typeof intent.origin === 'string')
        ? intent.origin.slice(0, 32) : null,
      reason: ['skip', 'boundary', 'queue-next'].includes(intent && intent.reason)
        ? intent.reason : 'skip',
      from, to, fromPosS, adoptedQueue,
      announceText: text,
      voice: c.voice,
      requestedAtMs: nowMs,
      segmentReadyAtMs: null,
      segment: null,
      segmentDurationS: null,
      buildMs: null,
      announceStartAtMs: nowMs + estBuildMs + c.leadInMs,
      crossfadeStartAtMs: nowMs + estBuildMs + c.leadInMs + estTtsS * 1000,
      switchCompleteAtMs: nowMs + estBuildMs + c.leadInMs
        + estTtsS * 1000 + c.crossfadeMs,
      estimated: true,
      error: null,
    };
    S.transition = tr;
    S.next = to;
    S.seq += 1;
    persist();
    // build async: listeners keep hearing passthrough current track
    // while preparing; the segment timeline starts when it is ready,
    // so nobody misses the voice. failure -> failed switch, stream
    // untouched, controller falls back local on its next poll.
    (async () => {
      const t0 = now();
      try {
        const tts = await ensureTts(to);
        const seg = await buildSegment({
          fromAudio, fromPosS, toAudio, tts, toTrackId: to.track_id,
          leadInMs: c.leadInMs, crossfadeMs: c.crossfadeMs,
          duckGain: c.duckGain,
        });
        if (S.transition !== tr || tr.status !== 'active') return;
        const readyMs = now();
        tr.buildMs = readyMs - t0;
        S.lastBuildMs = tr.buildMs;
        tr.segment = seg.buffer;
        tr.segmentDurationS = seg.durationS;
        tr.segmentReadyAtMs = readyMs;
        tr.estimated = false;
        tr.announceStartAtMs = readyMs + c.leadInMs;
        tr.crossfadeStartAtMs = tr.announceStartAtMs + tts.durationS * 1000;
        tr.switchCompleteAtMs = tr.crossfadeStartAtMs + c.crossfadeMs;
        S.seq += 1;
        later(tr.crossfadeStartAtMs - readyMs, () => { S.seq += 1; persist(); });
        later(tr.switchCompleteAtMs - readyMs, completeTransition);
        persist();
      } catch (e) {
        failTransition(tr, e);
      }
    })();
    return { status: 202, body: { ok: true, accepted: true, station: snapshot() } };
  }

  function effectivePos(state, nowMs) {
    if (!state) return 0;
    let pos = Number(state.position) || 0;
    const lastSeen = Date.parse(state.last_seen || '');
    if (state.is_playing && Number.isFinite(lastSeen)) {
      pos += Math.max(0, (nowMs - lastSeen) / 1000);
    }
    const dur = Number(state.duration) || 0;
    if (dur > 0) pos = Math.min(pos, dur);
    return Math.max(0, pos);
  }

  // fold an oz heartbeat into the station: current/next knowledge,
  // tts ahead-generation, and the natural-boundary announce when the
  // remaining time fits the lead. called from heartbeat ingest, the
  // streamer poll, and radio.json reads — whichever sees it first.
  function ownedPos(nowMs) {
    if (!S.current) return 0;
    let pos = (S.current.position_base_s || 0)
      + Math.max(0, (nowMs - (S.current.position_at_ms || nowMs)) / 1000);
    const dur = S.current.duration_s || 0;
    if (dur > 0) pos = Math.min(pos, dur);
    return Math.max(0, pos);
  }

  // station-owned boundary: no heartbeat in stream mode, so the
  // station clock fires the announce/crossfade itself.
  function maybeOwnedBoundary() {
    if (!S.owned || !S.current || !enabled()) return;
    if (S.transition && S.transition.status === 'active') return;
    const next = S.queue[0] || S.next;
    if (!next || next.track_id === S.current.track_id) return;
    const dur = S.current.duration_s || 0;
    if (!dur) return;
    const pos = ownedPos(now());
    const remaining = dur - pos;
    const c = cfg();
    const text = announceText(next, c.template);
    const cached = ttsCache.get(ttsKey(next, text, c.voice));
    const leadS = c.leadInMs / 1000 + (cached ? cached.durationS : 3.5)
      + c.crossfadeMs / 1000 + 1.5;
    const key = (S.current.started_at || '') + ':' + S.current.track_id
      + '->' + next.track_id;
    if (remaining <= leadS && S.boundaryKey !== key) {
      S.boundaryKey = key;
      requestNext({
        next_track_id: next.track_id, next_title: next.title,
        next_artist: next.artist, next_duration_s: next.duration_s,
        current_track_id: S.current.track_id,
        position_s: Math.max(0, Math.min(pos, dur - 0.5)),
        reason: 'boundary',
      }).catch((e) => { S.lastError = String(e && e.message || e); });
    }
  }

  function observe(state) {
    if (!state || typeof state.track_id !== 'string') return;
    const nowMs = now();
    if (S.transition && S.transition.status === 'active'
        && nowMs >= S.transition.switchCompleteAtMs
        && S.transition.segmentReadyAtMs) {
      completeTransition();
    }
    S.heartbeat = state;
    // direct-mode takeover: a fresh playing heartbeat on another
    // track after our switch means oz flipped back to direct.
    if (S.owned && S.current && state.track_id !== S.current.track_id
        && state.is_playing
        && (Date.parse(state.last_seen || '') || 0) > nowMs - 15000
        && !(S.transition && S.transition.status === 'active')) {
      S.owned = false;
    }
    const transitioning = S.transition && S.transition.status === 'active';
    if (!transitioning) {
      const cur = cleanTrack({
        track_id: state.track_id, title: state.title,
        artist: state.artist, duration_s: state.duration,
      });
      // a completed switch is authoritative until the heartbeat
      // catches up or clearly diverges (controller took over).
      const switchGrace = S.lastSwitch && S.lastSwitch.status === 'completed'
        && S.current && state.track_id !== S.current.track_id
        && (nowMs - Date.parse(S.lastSwitch.completed_at)) < 60000
        && !(Date.parse(state.last_seen || '') >
          Date.parse(S.lastSwitch.completed_at) + 2000);
      if (cur && !switchGrace && !S.owned) {
        if (S.current && S.current.track_id !== cur.track_id) {
          S.history.push(cleanTrack(S.current));
          if (S.history.length > 20) S.history.shift();
        }
        S.current = {
          ...cur,
          started_at: state.started_at || null,
          position_base_s: effectivePos(state, nowMs),
          position_at_ms: nowMs,
        };
      }
      // owned (stream) mode: next is the adopted queue's head
      // only — a stale heartbeat next must not resurrect a
      // cleared/edited queue tail.
      S.next = S.queue[0] || (S.owned ? null : (state.next_track_id
        && state.next_track_id !== state.track_id
        ? cleanTrack({
          track_id: state.next_track_id,
          title: state.next_title, artist: state.next_artist,
        })
        : null));
      if (S.next) generateAhead(S.next);
    }
    maybeOwnedBoundary();
    // natural boundary: announce over the outro seam.
    if (!transitioning && enabled() && state.is_playing && S.next
        && state.repeat !== 'one') {
      const dur = Number(state.duration) || 0;
      const pos = effectivePos(state, nowMs);
      const remaining = dur > 0 ? dur - pos : 0;
      const c = cfg();
      const text = announceText(S.next, c.template);
      const cached = ttsCache.get(ttsKey(S.next, text, c.voice));
      const leadS = c.leadInMs / 1000 + (cached ? cached.durationS : 3.5)
        + c.crossfadeMs / 1000 + 1.5; // segment build allowance
      const key = (state.started_at || '') + ':' + state.track_id
        + '->' + S.next.track_id;
      if (remaining > 0.5 && remaining <= leadS && S.boundaryKey !== key) {
        S.boundaryKey = key;
        requestNext({
          next_track_id: S.next.track_id,
          next_title: S.next.title, next_artist: S.next.artist,
          current_track_id: state.track_id,
          position_s: pos, reason: 'boundary',
        }).catch((e) => { S.lastError = String(e && e.message || e); });
      }
    }
  }

  // what the streamer should treat as oz's state: station transitions
  // and a just-completed switch override the (lagging) heartbeat;
  // otherwise the heartbeat itself. returns a heartbeat-shaped state.
  function effectiveState(heartbeat, nowMs) {
    nowMs = nowMs || now();
    const tr = S.transition;
    if (tr && tr.status === 'active' && tr.segmentReadyAtMs
        && nowMs < tr.switchCompleteAtMs && tr.from) {
      return {
        track_id: tr.from.track_id, title: tr.from.title,
        artist: tr.from.artist, is_playing: true,
        position: tr.fromPosS + Math.max(0, (nowMs - tr.segmentReadyAtMs) / 1000),
        duration: tr.from.duration_s || 0,
        started_at: heartbeat && heartbeat.started_at,
        last_seen: new Date(nowMs).toISOString(),
        station_transition: tr.id,
      };
    }
    if (S.lastSwitch && S.lastSwitch.status === 'completed' && S.current
        && heartbeat && heartbeat.track_id !== S.current.track_id) {
      const completedMs = Date.parse(S.lastSwitch.completed_at);
      const diverged = Date.parse(heartbeat.last_seen || '') > completedMs + 2000;
      if (!diverged && nowMs - completedMs < 60000) {
        return {
          track_id: S.current.track_id, title: S.current.title,
          artist: S.current.artist, is_playing: true,
          position: S.current.position_base_s
            + Math.max(0, (nowMs - S.current.position_at_ms) / 1000),
          duration: S.current.duration_s || 0,
          started_at: S.current.started_at,
          last_seen: new Date(nowMs).toISOString(),
          station_transition: S.lastSwitch.id,
        };
      }
    }
    if (S.owned && S.current) {
      maybeOwnedBoundary();
      return {
        track_id: S.current.track_id, title: S.current.title,
        artist: S.current.artist, is_playing: true,
        position: ownedPos(nowMs),
        duration: S.current.duration_s || 0,
        started_at: S.current.started_at,
        last_seen: new Date(nowMs).toISOString(),
        station_owned: true,
      };
    }
    return heartbeat;
  }

  function snapshot() {
    const nowMs = now();
    if (S.transition && S.transition.status === 'active'
        && S.transition.segmentReadyAtMs
        && nowMs >= S.transition.switchCompleteAtMs) {
      completeTransition();
    }
    const c = cfg();
    const cap = capability();
    const tr = S.transition && S.transition.status === 'active'
      ? S.transition : null;
    let phase = phaseAt(nowMs);
    if (phase === 'playing') {
      const hbStale = !S.heartbeat
        || (nowMs - (Date.parse(S.heartbeat.last_seen || '') || 0))
          > lib.NOW_STALE_MS;
      const switchFresh = S.lastSwitch
        && S.lastSwitch.status === 'completed'
        && (nowMs - Date.parse(S.lastSwitch.completed_at)) < 60000;
      if (!S.current || (hbStale && !switchFresh && !S.owned)) phase = 'off-air';
      else if (S.heartbeat && !S.heartbeat.is_playing && !switchFresh
        && !S.owned) {
        phase = 'paused';
      }
    }
    const cur = tr && phase !== 'playing' ? tr.from : S.current;
    const pub = (t) => (t ? {
      track_id: t.track_id, title: t.title, artist: t.artist,
      duration_s: t.duration_s || null,
      duration: t.duration_s || null,
    } : null);
    let positionS = null;
    if (S.current && !tr) {
      positionS = Math.round((S.owned ? ownedPos(nowMs)
        : (S.current.position_base_s
          + (S.heartbeat && S.heartbeat.is_playing
            ? Math.max(0, (nowMs - S.current.position_at_ms) / 1000)
            : 0))) * 10) / 10;
    }
    const out = {
      ok: true,
      station: 'la.playa radio',
      phase,
      seq: S.seq,
      current: cur ? {
        ...pub(cur),
        position: null, // filled below once positionS is known
        is_playing: phase === 'playing' || phase === 'announcing'
          || phase === 'crossfading',
        started_at: (S.current && S.current.started_at) || null,
      } : null,
      switch_id: S.switchCount,
      pending: tr ? {
        intent_id: tr.id, action: tr.action || 'next',
        track_id: tr.to.track_id,
        requested_at: new Date(tr.requestedAtMs).toISOString(),
      } : null,
      current_track_id: cur ? cur.track_id : null,
      next: pub(tr ? tr.to : S.next),
      next_track_id: (tr ? tr.to : S.next)
        ? (tr ? tr.to : S.next).track_id : null,
      is_playing: S.owned || Boolean(S.heartbeat && S.heartbeat.is_playing) || Boolean(tr),
      queue: S.queue.map(pub), queue_total: S.queue.length, owned: S.owned,
      position_s: positionS,
      transition: tr ? {
        id: tr.id, reason: tr.reason,
        from_track_id: tr.from ? tr.from.track_id : null,
        to_track_id: tr.to.track_id,
        announce_text: tr.announceText,
        voice: tr.voice,
        preparing: !tr.segmentReadyAtMs,
        segment_ready: Boolean(tr.segmentReadyAtMs),
        estimated: tr.estimated,
        requested_at: new Date(tr.requestedAtMs).toISOString(),
        announce_start_at: new Date(tr.announceStartAtMs).toISOString(),
        crossfade_start_at: new Date(tr.crossfadeStartAtMs).toISOString(),
        switch_complete_at: new Date(tr.switchCompleteAtMs).toISOString(),
        build_ms: tr.buildMs,
        error: tr.error,
      } : null,
      switch_complete_at: tr
        ? new Date(tr.switchCompleteAtMs).toISOString()
        : (S.lastSwitch ? S.lastSwitch.completed_at : null),
      // where the next track will be when the switch completes:
      // it fades in over the crossfade, so the controller seeks
      // here on switch to stay with the stream.
      next_position_s: c.crossfadeMs / 1000,
      // advertised stream offset estimate: segment build (measured,
      // last transition) + pacing buffer. controllers sync display
      // off switch_complete_at/seq, not this number.
      radio_latency_ms: PACING_MS + (S.lastBuildMs || 0),
      latency_breakdown: {
        segment_build_ms: S.lastBuildMs, pacing_ms: PACING_MS,
      },
      announce: {
        enabled: enabled(),
        ffmpeg: cap.ffmpeg, flite: cap.flite,
        voice: c.voice, duck_gain: c.duckGain,
        crossfade_ms: c.crossfadeMs, lead_in_ms: c.leadInMs,
        tts_cached_tracks: ttsCache.size,
      },
      last_switch: S.lastSwitch,
      last_error: S.lastError,
      updated_at: new Date(nowMs).toISOString(),
    };
    if (out.current) out.current.position = positionS;
    return out;
  }

  // streamer-internal view: snapshot + the segment bytes/timing a
  // listener splices. never serialized to http.
  function internal() {
    const tr = S.transition;
    return {
      snapshot: snapshot(),
      transition: tr && tr.segment ? {
        id: tr.id, status: tr.status,
        segment: tr.segment,
        segmentReadyAtMs: tr.segmentReadyAtMs,
        segmentDurationS: tr.segmentDurationS,
        crossfadeStartAtMs: tr.crossfadeStartAtMs,
        switchCompleteAtMs: tr.switchCompleteAtMs,
        to: tr.to, from: tr.from,
      } : null,
    };
  }

  return {
    requestNext, observe, snapshot, internal, effectiveState,
    ensureTts, generateAhead, enabled,
    _state: S, _ttsCache: ttsCache,
  };
}

const station = createStation();

// ---- http: GET radio.json / station.json, POST radio/queue-next ----
// radio.json is public (same material /now already advertises).
// queue-next auth is the command channel's auth: oz token or the
// scoped PLAYER_COMMAND_KEY (lib.validCommandKey).
async function getHeartbeat() {
  if (!lib.kvConfigured()) return null;
  try {
    const raw = await lib.kv('GET', lib.NOW_OZ_KEY);
    if (!raw) return null;
    const state = JSON.parse(raw);
    return (state && typeof state.track_id === 'string') ? state : null;
  } catch (e) { return null; }
}

const handler = async (req, res) => {
  const pathname = (() => {
    try { return new URL(req.url || '/', 'http://localhost').pathname; }
    catch (e) { return ''; }
  })();
  const isQueueNext = pathname.endsWith('/queue-next')
    || pathname.endsWith('/radio/queue')
    || (req.query && (req.query.sub === 'queue-next'
      || req.query.sub === 'queue'));
  if (isQueueNext) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return lib.sendError(res, 405, 'method not allowed');
    }
    let body;
    try { body = await lib.readJson(req); } catch (e) {
      return lib.sendError(res, e.status || 400, 'invalid json');
    }
    if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
    const viaKey = lib.validCommandKey(req, body);
    if (!viaKey && !await lib.validateOzToken(body.token || body.oztoken)) {
      return lib.sendError(res, 401, 'oz login or command key required');
    }
    station.observe(await getHeartbeat());
    const r = await station.requestNext(body);
    if (r.status === 202 && body.action) {
      // controller contract ack: queued, not switched. display
      // flips only when radio.json advertises completion.
      const snap = r.body.station;
      return lib.sendJson(res, 200, {
        ok: true,
        intent_id: snap.transition ? snap.transition.id : null,
        phase: snap.phase, next: snap.next, station: snap,
        ...(r.body.synced ? { synced: true } : {}),
        ...(typeof r.body.queued === 'number'
          ? { queued: r.body.queued } : {}),
        ...(typeof r.body.queue_total === 'number'
          ? { queue_total: r.body.queue_total } : {}),
      });
    }
    return lib.sendJson(res, r.status, r.body);
  }
  // radio.json / station.json
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return lib.sendError(res, 405, 'method not allowed');
  }
  station.observe(await getHeartbeat());
  return lib.sendJson(res, 200, station.snapshot());
};

handler.station = station;
handler._internals = {
  createStation, sanitizeSpeech, announceText, escapeFliteText,
  cleanTrack, config, detectCapability, SEGMENT_BPS,
};

module.exports = handler;
