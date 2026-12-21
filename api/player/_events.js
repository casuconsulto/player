// POST /api/player/events — batch ingest for the event-sourced
// listen log (stage 1 of offline la.playa, oz Dec 11, 2026).
// underscore module dispatched by router.js; public url via
// vercel.json rewrite.
//
// the client (assets/event-outbox.js) writes every play/listen
// event to an IndexedDB outbox first, then syncs in batches here.
// events generated offline keep their client_ts, so stats land on
// the day the listening actually happened. this endpoint is the
// only writer the player uses now; /api/player/play and
// /api/player/listen stay live for legacy/other clients but the
// player no longer posts to them (no double-counting: an event
// exists in exactly one path).
//
// body { events: [ { event_id, type, track_id, listened_seconds,
//   client_ts, via?, sid?, oz_present? } ], sid?, oztoken? }
// - batch cap 200; client chunks.
// - per-event validation: known track (via _meta), type play|listen,
//   listened_seconds 0..86400, client_ts parseable, not >1 day in
//   the future, not >1 year in the past. invalid events are
//   rejected individually with a reason; the rest still land.
// - dedupe by event_id: player:event-id:<id> SET NX EX 90 days.
//   a retry of an accepted batch returns those ids as duplicates
//   and stores nothing twice. marks are written before the LPUSH
//   and rolled back if the LPUSH fails, so a failed ingest can be
//   retried whole.
// - identity identical to _play/_listen: via only ever 'share';
//   sid fingerprint (per-event, falling back to top-level); a valid
//   oztoken marks oz:true — but only on events whose oz_present is
//   not false, so a visitor event queued before oz logged in on
//   the same browser doesn't become personal at flush time. the
//   token itself is never stored.
// - local files (stage 3, Dec 11, 2026): track_id `local:<hash>`
//   (client-minted from name+size) is accepted without _meta —
//   the file never leaves the device, only this listen metadata
//   does. title/artist ride in the payload for local events only
//   (library events ignore client title/artist; _meta is truth),
//   sanitized: control chars stripped, capped 200 chars. stored
//   source is 'local'; stats count it like any track.
// - stored event shape = the existing player:plays shape plus
//   event_id, client_ts, received_at; ts = client_ts (stats day
//   attribution; _stats rollup reads ts and ignores extras).
// response { ok, accepted: [ids], duplicates: [ids],
//   rejected: [{ id, reason }] } — client deletes all three sets
//   from its outbox (rejected will never succeed; keeping them
//   would poison the queue).

const lib = require('./_lib');
const META = require('./_meta');

const BATCH_CAP = 200;
const EVENT_ID_TTL_SECONDS = 90 * 24 * 3600; // dedupe retention
const FUTURE_SKEW_MS = 24 * 3600 * 1000;
const PAST_LIMIT_MS = 365 * 24 * 3600 * 1000;

const LOCAL_ID_RE = /^local:[a-z0-9]{8,64}$/;

// client-supplied display text (local events only): strip control
// chars, collapse whitespace, cap length. never trusted as markup —
// stats/recaps render it as text, and this keeps the log clean.
function cleanText(value, cap) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, cap || 200);
}

function validateEvent(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { reason: 'not an object' };
  }
  const id = typeof raw.event_id === 'string' ? raw.event_id : '';
  if (!id || id.length > 128) return { reason: 'bad event_id' };
  if (raw.type !== 'play' && raw.type !== 'listen') {
    return { id, reason: 'bad type' };
  }
  const trackId = String(raw.track_id || '');
  let meta = META[trackId];
  if (!meta && LOCAL_ID_RE.test(trackId)) {
    meta = {
      title: cleanText(raw.title) || 'local file',
      artist: cleanText(raw.artist),
      source: 'local',
    };
  }
  if (!meta) return { id, reason: 'unknown track' };
  const listened = Number(raw.listened_seconds);
  if (!Number.isFinite(listened) || listened < 0 || listened > 86400) {
    return { id, reason: 'listened_seconds must be a number 0..86400' };
  }
  const clientTs = Date.parse(raw.client_ts);
  if (!Number.isFinite(clientTs)) return { id, reason: 'bad client_ts' };
  if (clientTs - now > FUTURE_SKEW_MS) return { id, reason: 'client_ts too far in future' };
  if (now - clientTs > PAST_LIMIT_MS) return { id, reason: 'client_ts too far in past' };
  return { id, trackId, meta, listened, clientTs };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!Array.isArray(body.events)) {
    return lib.sendError(res, 400, 'events must be an array');
  }
  if (body.events.length > BATCH_CAP) {
    return lib.sendError(res, 400, `batch cap is ${BATCH_CAP} events`);
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');

  const now = Date.now();
  const receivedAt = new Date(now).toISOString();
  const ozValid = await lib.validateOzToken(body.oztoken);

  const rejected = [];
  const candidates = [];
  const seenInBatch = new Set();
  for (const raw of body.events) {
    const v = validateEvent(raw, now);
    if (v.reason) {
      rejected.push({ id: v.id || null, reason: v.reason });
      continue;
    }
    if (seenInBatch.has(v.id)) {
      // same id twice in one batch: second copy is a duplicate,
      // reported after dedupe so the client can drop both.
      candidates.push({ ...v, raw, intraBatchDup: true });
      continue;
    }
    seenInBatch.add(v.id);
    candidates.push({ ...v, raw });
  }

  const accepted = [];
  const duplicates = [];
  const fresh = candidates.filter((c) => !c.intraBatchDup);
  for (const c of candidates) if (c.intraBatchDup) duplicates.push(c.id);

  if (fresh.length) {
    // dedupe marks first (SET NX EX), one pipeline.
    let marks;
    try {
      marks = await lib.kvPipeline(fresh.map((c) => [
        'SET', lib.EVENT_ID_PREFIX + c.id, '1', 'NX', 'EX', String(EVENT_ID_TTL_SECONDS),
      ]));
    } catch (e) {
      return lib.sendError(res, e.status || 502, 'kv unavailable');
    }
    const toStore = [];
    fresh.forEach((c, i) => {
      if (marks[i] === 'OK') toStore.push(c);
      else duplicates.push(c.id);
    });

    if (toStore.length) {
      const entries = toStore.map((c) => {
        const event = {
          track_id: c.trackId,
          title: c.meta.title,
          artist: c.meta.artist,
          source: c.meta.source,
          ts: new Date(c.clientTs).toISOString(),
          listened_seconds: Math.round(c.listened),
          type: c.raw.type,
          event_id: c.id,
          client_ts: new Date(c.clientTs).toISOString(),
          received_at: receivedAt,
        };
        if (c.raw.via === 'share') event.via = 'share';
        const sid = lib.isSid(c.raw.sid) ? c.raw.sid
          : (lib.isSid(body.sid) ? body.sid : null);
        if (sid) event.sid = sid;
        if (ozValid && c.raw.oz_present !== false) event.oz = true;
        return JSON.stringify(event);
      });
      try {
        // LPUSH with multiple values puts the last value at the
        // head: batch [first, second, third] lands newest-first
        // as third, second, first — same relative order the old
        // one-by-one posts produced.
        await lib.kv('LPUSH', lib.PLAYS_KEY, ...entries);
      } catch (e) {
        // roll back dedupe marks so the client can retry the batch.
        try {
          await lib.kvPipeline(toStore.map((c) => ['DEL', lib.EVENT_ID_PREFIX + c.id]));
        } catch { /* marks expire in 90d; events lost only if retry never comes */ }
        return lib.sendError(res, e.status || 502, 'kv unavailable');
      }
      for (const c of toStore) accepted.push(c.id);
    }
  }

  return lib.sendJson(res, 200, { ok: true, accepted, duplicates, rejected });
};

// exported for tests
module.exports.validateEvent = validateEvent;
module.exports.BATCH_CAP = BATCH_CAP;
