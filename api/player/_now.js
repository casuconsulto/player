// /api/player/now — what's playing right now, per identity.
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// public, no auth (external services read it without a login).
//
// POST — heartbeat from the player. body { track_id, is_playing,
//   position, duration, started_at, sid?, oztoken? }. the server
//   validates the track id and stores one json value, overwritten
//   each heartbeat, under a per-identity key:
//     a valid oz token  -> player:now:oz
//     otherwise, a sid  -> player:now:<sid>
//   a fingerprint heartbeat must never overwrite player:now:oz — the
//   key is chosen from the validated token, never from the client.
//   response: 200 { ok, oz } — oz says whether the token validated.
//   a heartbeat with neither a valid token nor a sid is malformed (400).
// GET — read the state. no query param -> oz's now-playing
//   (player:now:oz). ?session=<sid> -> that fingerprint's state.
//   response shape, both ways:
//     { ok, track: { track_id, title, artist, source, cover_url,
//       listen_url, short_url } | null,
//       is_playing, started_at, position, duration, last_seen, stale }
//   cover_url is the track's cover art (null when the track has none
//   — seed suno tracks have no art; the reader decides how to render
//   that, not this endpoint). listen_url is the track's share url,
//   /listen/<id>/, so a reader can link the track; short_url is the
//   compact /listen/<short>/ form next to it (listen_url is unchanged
//   — the bouncer's :np.link reads it). both are stored with the
//   state: listen_url is derived server-side from the track id;
//   short_url from _meta's short_id; cover_url comes from _meta when
//   the build provides it, else from a client-sent value validated as
//   an https url.
//   staleness: no heartbeat for ~90s means not playing — the last
//   track is kept with is_playing:false and stale:true, so a reader
//   can tell a pause from a dead tab. nothing ever stored -> track
//   null, is_playing false, stale false.

const lib = require('./_lib');
const META = require('./_meta');
const sessions = require('./_sessions');

function emptyState() {
  return {
    ok: true,
    track: null,
    is_playing: false,
    started_at: null,
    position: 0,
    duration: 0,
    last_seen: null,
    stale: false,
  };
}

function clampNum(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 86400) return fallback;
  return Math.round(n * 10) / 10;
}

async function handleGet(req, res) {
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  const session = req.query.session;
  let key = lib.NOW_OZ_KEY;
  // session targeting: ?target=desktop|mobile|web|<sid> reads that
  // device session's state; sessions list rides along additively.
  const registry = await sessions.readRegistry();
  const sessionList = sessions.sortedSessions(registry).map((e) => ({
    session_id: e.session_id, label: e.label, device_class: e.device_class,
    last_seen: e.last_seen, poll_seen: e.poll_seen,
    stale: (Date.now() - Math.max(Date.parse(e.last_seen || '') || 0,
      Date.parse(e.poll_seen || '') || 0)) > lib.NOW_STALE_MS,
    now_playing: e.now_playing || null,
  }));
  const primaryId = sessionList.length ? sessionList[0].session_id : null;
  if (req.query.target !== undefined) {
    const resolved = sessions.resolveTarget(registry, String(req.query.target));
    if (resolved.sid) key = lib.NOW_PREFIX + 'session:' + resolved.sid;
  } else if (session !== undefined) {
    if (!lib.isSid(String(session))) return lib.sendError(res, 400, 'bad session');
    key = lib.NOW_PREFIX + String(session);
  }
  const withSessions = (obj) => ({ ...obj, sessions: sessionList, primary_session_id: primaryId });
  let raw;
  try {
    raw = await lib.kv('GET', key);
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
  if (!raw) return lib.sendJson(res, 200, withSessions(emptyState()));
  let state;
  try {
    state = JSON.parse(raw);
  } catch (e) {
    return lib.sendJson(res, 200, withSessions(emptyState()));
  }
  if (!state || typeof state.track_id !== 'string') return lib.sendJson(res, 200, withSessions(emptyState()));
  const lastSeen = Date.parse(state.last_seen || '');
  const stale = !Number.isFinite(lastSeen) || (Date.now() - lastSeen) > lib.NOW_STALE_MS;
  // short_url is the compact /listen/<short>/ form, next to the
  // semantic listen_url — additive, listen_url is unchanged (the
  // bouncer's :np.link reads it). derived from _meta at read time so
  // an old stored state still resolves; stored states also carry it
  // (see handlePost).
  const meta = META[state.track_id] || {};
  const shortId = meta.short_id || null;
  // queue/shuffle/repeat ride along for the /remote/ page (Dec 10,
  // 2026): the heartbeat sends them, the state stores them, the
  // reader renders them. additive only — old stored states lack
  // them and read back as null/false/'off'. the /np bouncer command
  // reads track/is_playing/position/duration and is unaffected.
  return lib.sendJson(res, 200, withSessions({
    ok: true,
    track: {
      track_id: state.track_id,
      title: state.title || state.track_id,
      artist: state.artist || '',
      source: state.source || '',
      cover_url: state.cover_url || null,
      listen_url: state.listen_url || ('/listen/' + state.track_id + '/'),
      short_url: state.short_url || (shortId ? ('/listen/' + shortId + '/') : null),
    },
    is_playing: stale ? false : !!state.is_playing,
    started_at: state.started_at || null,
    position: clampNum(state.position, 0),
    duration: clampNum(state.duration, 0),
    last_seen: state.last_seen || null,
    stale,
    // next track (dec 17 2026): what the crossfade/skip will take,
    // for the radio station announcer (docs/radio-stream.md).
    next_track: (typeof state.next_track_id === 'string' && state.next_track_id)
      ? {
        track_id: state.next_track_id,
        title: state.next_title || null,
        artist: state.next_artist || null,
      } : null,
    next_track_id: (typeof state.next_track_id === 'string' && state.next_track_id)
      ? state.next_track_id : null,
    queue_position: (typeof state.queue_position === 'number' && state.queue_position >= 1) ? Math.floor(state.queue_position) : null,
    queue_total: (typeof state.queue_total === 'number' && state.queue_total >= 0) ? Math.floor(state.queue_total) : null,
    shuffle: state.shuffle === true,
    repeat: (state.repeat === 'all' || state.repeat === 'one') ? state.repeat : 'off',
  }));
}

async function handlePost(req, res) {
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  const trackId = String(body.track_id || '');
  let meta = META[trackId];
  if (!meta && /^local:[a-z0-9]{8,64}$/.test(trackId)) {
    // local file (stage 3): no _meta exists — the file never left
    // the device. title/artist ride in the heartbeat, sanitized
    // the same way as the events ingest.
    const clean = (v) => (typeof v === 'string'
      ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ')
          .trim().slice(0, 200)
      : '');
    meta = {
      title: clean(body.title) || 'local file',
      artist: clean(body.artist),
      source: 'local',
    };
  }
  if (!meta && trackId && typeof body.title === 'string' && body.title.trim()) {
    // live-merged track newer than baked _meta (pond ingestion grows
    // library without redeploy): client metadata, sanitized, same
    // trust level as local files. without this heartbeat 400s and
    // /np goes stale for every newly ingested track.
    const clean = (v) => (typeof v === 'string'
      ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ')
          .trim().slice(0, 200)
      : '');
    meta = { title: clean(body.title), artist: clean(body.artist),
      source: clean(body.source) || 'library' };
  }
  if (!meta) return lib.sendError(res, 400, 'unknown track');
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  // identity decides the key: a valid oz token writes player:now:oz,
  // anything else writes that fingerprint's own key. a heartbeat with
  // neither is malformed.
  const ozValid = await lib.validateOzToken(body.oztoken);
  let key = null;
  if (ozValid) key = lib.NOW_OZ_KEY;
  else if (lib.isSid(body.sid)) key = lib.NOW_PREFIX + body.sid;
  if (!key) return lib.sendError(res, 400, 'sid required');
  // started_at is when this track started in this session (the client
  // sets it on loadTrack). trust it when it parses and isn't from the
  // future; otherwise keep the stored value for the same track, or now.
  const now = new Date();
  let startedAt = null;
  if (typeof body.started_at === 'string') {
    const parsed = Date.parse(body.started_at);
    if (Number.isFinite(parsed) && parsed <= now.getTime() + 3600000) {
      startedAt = new Date(parsed).toISOString();
    }
  }
  if (!startedAt) {
    try {
      const prevRaw = await lib.kv('GET', key);
      if (prevRaw) {
        const prev = JSON.parse(prevRaw);
        if (prev && prev.track_id === trackId && typeof prev.started_at === 'string') {
          startedAt = prev.started_at;
        }
      }
    } catch (e) { /* fall through to now */ }
  }
  if (!startedAt) startedAt = now.toISOString();
  const state = {
    track_id: trackId,
    title: meta.title,
    artist: meta.artist,
    source: meta.source,
    cover_url: null,
    listen_url: meta.source === 'local' ? '/local/' : '/listen/' + trackId + '/',
    short_url: (typeof meta.short_id === 'string' && meta.short_id !== '') ? ('/listen/' + meta.short_id + '/') : null,
    is_playing: body.is_playing === true,
    started_at: startedAt,
    position: clampNum(body.position, 0),
    duration: clampNum(body.duration, 0),
    last_seen: now.toISOString(),
    // queue/shuffle/repeat for the /remote/ page: the client sends
    // them, the server stores what it gets and nothing else — a
    // bad value is dropped, never stored.
    queue_position: (typeof body.queue_position === 'number' && Number.isFinite(body.queue_position) && body.queue_position >= 1) ? Math.floor(body.queue_position) : null,
    queue_total: (typeof body.queue_total === 'number' && Number.isFinite(body.queue_total) && body.queue_total >= 0) ? Math.floor(body.queue_total) : null,
    shuffle: body.shuffle === true,
    repeat: (body.repeat === 'all' || body.repeat === 'one') ? body.repeat : 'off',
    // next_track_id (dec 17 2026): the track the queue will take
    // next (shuffle/repeat aware, computed client-side; repeat-one
    // sends null). title/artist ride along for the announcer.
    // validated like the track id; a bad value drops to null.
    next_track_id: (typeof body.next_track_id === 'string'
      && body.next_track_id.length >= 1 && body.next_track_id.length <= 128
      && !/[\u0000-\u001f\u007f]/.test(body.next_track_id)
      && body.next_track_id !== trackId) ? body.next_track_id : null,
    next_title: (typeof body.next_title === 'string' && body.next_title.trim())
      ? body.next_title.replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 200) : null,
    next_artist: (typeof body.next_artist === 'string' && body.next_artist.trim())
      ? body.next_artist.replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 200) : null,
  };
  // cover art: _meta carries it when the build provides it (added
  // Dec 9, 2026 for the /np bouncer command — the reader needs the
  // art with the track). otherwise take a client-sent value, but
  // only a plain https url — never trust an arbitrary string into
  // the state an external service renders. null when the track has
  // no art (seed suno tracks): the reader decides how to render that.
  if (typeof meta.cover_url === 'string' && meta.cover_url !== '') {
    state.cover_url = meta.cover_url;
  } else if (typeof body.cover_url === 'string' && /^https:\/\/[^/ ]+/.test(body.cover_url)) {
    state.cover_url = body.cover_url;
  }
  try {
    // one pipeline for both keys (dec 14 2026): heartbeat response
    // must not serialize behind multiple store round trips.
    const writes = [['SET', key, JSON.stringify(state)]];
    if (ozValid && lib.isSid(body.sid)) {
      writes.push(['SET', lib.NOW_PREFIX + 'session:' + body.sid, JSON.stringify(state)]);
    }
    await lib.kvPipeline(writes);
    if (ozValid && lib.isSid(body.sid)) {
      await sessions.touchSession(body.sid, {
        label: body.label, device_class: body.device_class,
        ua: req.headers && req.headers['user-agent'],
        track_id: trackId, is_playing: state.is_playing,
      }, 'heartbeat');
    }
    if (ozValid) {
      // feed the radio station: current/next knowledge, tts
      // ahead-generation, boundary announce (dec 17 2026). lazy
      // require, failure never fails the heartbeat.
      try { require('./_station').station.observe(state); } catch (e) {}
    }
    return lib.sendJson(res, 200, { ok: true, oz: ozValid });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
}

module.exports = async (req, res) => {
  if (req.method === 'GET') return handleGet(req, res);
  if (req.method === 'POST') return handlePost(req, res);
  res.setHeader('Allow', 'GET, POST');
  return lib.sendError(res, 405, 'method not allowed');
};
