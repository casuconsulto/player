// GET /api/player/stats?year=2026|all — aggregate the play log.
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// public, no auth (read-only rollup of the public play log).
// returns { ok, year, total_plays, total_seconds, distinct_tracks,
//   top_tracks[], top_artists[], by_source{}, by_day[], shared{} }.
// the top-level rollup is PERSONAL only. login identity decides
// (oz dec 19 2026, undoing the play-url segregation): an event
// with a valid oz token (stored as oz:true — the token itself is
// never stored) is personal no matter which url the session
// entered on, so historical via:'share' + oz:true events count
// personal too. an event is a visitor only with no oz token:
// via:'share' (a session that started on a direct link —
// /listen/, /playlist/, /track/, ?playing=) or a fingerprint sid
// (a browser that isn't logged in as oz). no identity fields at
// all stays personal (legacy pre-identity events — the whole
// pre-share log, no migration). visitor events are rolled up
// separately under `shared`, with the same shape (total_plays,
// total_seconds, distinct_tracks, top_tracks, top_artists, by_source,
// by_day), so the data isn't lost.
// top lists are capped at 25; by_day is newest-first, capped at 90.

const lib = require('./_lib');

// roll one list of events into the stats shape: plays count only from
// type 'play' (or missing) events, listen deltas add seconds only.
function rollup(events) {
  let totalSeconds = 0;
  let totalPlays = 0;
  const trackMap = new Map();
  const artistMap = new Map();
  const sourceMap = {};
  const dayMap = new Map();
  for (const ev of events) {
    // listen deltas (type 'listen') add seconds but never count as plays;
    // events with no type are the original play events.
    const isPlay = !ev.type || ev.type === 'play';
    const sec = Number(ev.listened_seconds) || 0;
    totalSeconds += sec;
    if (isPlay) totalPlays += 1;
    const t = trackMap.get(ev.track_id) || { track_id: ev.track_id, title: ev.title || ev.track_id, artist: ev.artist || '', source: ev.source || '', plays: 0, seconds: 0 };
    if (isPlay) t.plays += 1; t.seconds += sec; trackMap.set(ev.track_id, t);
    const a = artistMap.get(ev.artist || '') || { artist: ev.artist || '', plays: 0, seconds: 0 };
    if (isPlay) a.plays += 1; a.seconds += sec; artistMap.set(ev.artist || '', a);
    const s = sourceMap[ev.source || ''] || { plays: 0, seconds: 0 };
    if (isPlay) s.plays += 1; s.seconds += sec; sourceMap[ev.source || ''] = s;
    const day = ev.ts.slice(0, 10);
    const d = dayMap.get(day) || { day, plays: 0, seconds: 0 };
    if (isPlay) d.plays += 1; d.seconds += sec; dayMap.set(day, d);
  }
  const byCount = (a, b) => b.plays - a.plays || b.seconds - a.seconds;
  const topTracks = [...trackMap.values()].sort(byCount).slice(0, 25);
  const topArtists = [...artistMap.values()].sort(byCount).slice(0, 25);
  const byDay = [...dayMap.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 90);
  const playCounts = {};
  for (const t of trackMap.values()) {
    if (t.plays > 0) playCounts[t.track_id] = t.plays;
  }
  return {
    play_counts: playCounts,
    total_plays: totalPlays,
    total_seconds: Math.round(totalSeconds),
    distinct_tracks: trackMap.size,
    top_tracks: topTracks,
    top_artists: topArtists,
    by_source: sourceMap,
    by_day: byDay,
  };
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return lib.sendError(res, 405, 'method not allowed');
  }
  const year = String(req.query.year || '2026');
  if (year !== 'all' && !/^\d{4}$/.test(year)) {
    return lib.sendError(res, 400, 'year must be yyyy or all');
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  let raw;
  try {
    raw = await lib.kv('LRANGE', lib.PLAYS_KEY, 0, lib.PLAYS_READ_CAP - 1);
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
  const events = [];
  for (const item of raw || []) {
    try {
      const ev = JSON.parse(item);
      if (!ev || typeof ev.track_id !== 'string' || typeof ev.ts !== 'string') continue;
      if (year !== 'all' && !ev.ts.startsWith(year + '-')) continue;
      events.push(ev);
    } catch { /* skip bad entries */ }
  }

  // visitor events are split off before the rollup: the top-level
  // numbers stay oz's personal stats, and the visitor segment is
  // reported separately so the data isn't lost. identity first:
  // oz:true is always personal (even via:'share' — the entry url
  // no longer segregates a logged-in listen); a visitor is a
  // via:'share' or fingerprint-sid event with no oz token; a
  // legacy no-identity event is personal.
  const isVisitor = (ev) => !ev.oz && (ev.via === 'share'
    || (typeof ev.sid === 'string' && ev.sid !== ''));
  const personal = events.filter((ev) => !isVisitor(ev));
  const shared = events.filter(isVisitor);
  const p = rollup(personal);
  const s = rollup(shared);

  // play_counts (every track's personal play count) only when
  // asked (?counts=1, the web sort-by-playcount fetch) — the
  // recaps payload stays as it was.
  if (String(req.query.counts || '') !== '1') {
    delete p.play_counts;
    delete s.play_counts;
  }
  return lib.sendJson(res, 200, {
    ok: true,
    year,
    ...p,
    shared: s,
  });
};

module.exports._internals = { rollup, isVisitor: (ev) => !ev.oz && (ev.via === 'share' || (typeof ev.sid === 'string' && ev.sid !== '')) };
