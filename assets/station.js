// assets/station.js — station announcer contract, controller half
// (oz dec 17 2026 00:51 cst; spec docs/radio-stream.md "station
// announcer contract"). pure logic only: parse GET /player/radio.json
// defensively, format the phase readout, build POST
// /player/radio/queue intent bodies, detect the switch-complete
// event. no fetch, no dom — index-player.js owns those, the desktop
// daemon mirrors this shape in go (station.go). load before
// index-player.js. also require()-able from node tests.
(function (root) {
  'use strict';
  if (root.Station) return;

  var PHASES = ['off-air', 'idle', 'playing', 'paused',
    'announcing', 'crossfading'];

  function str(v) { return typeof v === 'string' ? v : ''; }
  function num(v) {
    return typeof v === 'number' && isFinite(v) ? v : 0;
  }
  function obj(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  }

  // one track-ish object, any of the shapes the server might use:
  // {track_id|id, title, artist, position, duration, is_playing,
  // started_at}. null when there's no title and no id (nothing).
  function parseTrack(raw) {
    var t = obj(raw);
    if (!t) return null;
    var out = {
      track_id: str(t.track_id) || str(t.id),
      title: str(t.title),
      artist: str(t.artist),
      position: num(t.position),
      duration: num(t.duration),
      is_playing: t.is_playing === true,
      started_at: str(t.started_at),
    };
    if (!out.track_id && !out.title) return null;
    return out;
  }

  // radio.json -> normalized state, or null for garbage. defensive
  // aliases (contract doc): current_track/next_track, state for
  // phase, and the flat /now shape ({track, is_playing, stale}) so a
  // not-yet-landed radio.json degrading to /now still renders.
  // unknown phases survive verbatim (lowercased) — display them,
  // don't guess; only announcing/crossfading mean "switching".
  function parseState(raw) {
    var d = obj(raw);
    if (!d) return null;
    var current = parseTrack(d.current || d.current_track || d.track);
    if (current && d.track && !d.current && !d.current_track) {
      // flat /now: playback fields live beside the track
      current.is_playing = d.is_playing === true;
      current.position = num(d.position);
      current.duration = num(d.duration);
      current.started_at = str(d.started_at);
    }
    var phase = str(d.phase) || str(d.state);
    phase = phase.toLowerCase().replace(/_/g, '-');
    if (!phase) {
      if (d.stale || !current) phase = 'off-air';
      else phase = current.is_playing ? 'playing' : 'paused';
    }
    if (d.stale && phase === 'playing') phase = 'off-air';
    var pending = obj(d.pending);
    // station queue (oz dec 17): queue[] after current.
    // queue_known distinguishes "station queue is empty" from
    // "server didn't say" (/now fallback) — mirror must not
    // touch the local tail on unknown data.
    var queue = null;
    if (Array.isArray(d.queue)) {
      queue = [];
      for (var qi = 0; qi < d.queue.length; qi++) {
        var qt = parseTrack(d.queue[qi]);
        if (qt && qt.track_id) queue.push(qt);
      }
    }
    return {
      phase: phase,
      current: current,
      next: parseTrack(d.next || d.next_track),
      queue: queue,
      queue_known: queue !== null,
      pending: pending ? {
        intent_id: str(pending.intent_id) || str(pending.id),
        action: str(pending.action),
        track_id: str(pending.track_id),
        requested_at: str(pending.requested_at),
      } : null,
      switch_id: (typeof d.switch_id === 'number' ||
        typeof d.switch_id === 'string') ? d.switch_id : null,
      updated_at: str(d.updated_at),
    };
  }

  function isSwitching(state) {
    return !!state && (state.phase === 'announcing' ||
      state.phase === 'crossfading');
  }

  // switch-complete event: phase left announcing/crossfading, or
  // switch_id / current track changed under us. this — not the
  // intent ack — is what updates the local display.
  function switchComplete(prev, next) {
    if (!prev || !next) return false;
    if (isSwitching(prev) && !isSwitching(next)) return true;
    if (prev.switch_id !== null && next.switch_id !== null &&
        String(prev.switch_id) !== String(next.switch_id)) return true;
    var a = prev.current && prev.current.track_id;
    var b = next.current && next.current.track_id;
    return !!(a && b && a !== b);
  }

  function trackLabel(t) {
    if (!t) return '';
    return t.artist ? t.title + ' — ' + t.artist : t.title;
  }

  // the readout line. during a switch the current track stays
  // now-playing and the phase + next ride along; the display only
  // flips when radio.json advertises the completed switch.
  function label(state) {
    if (!state || state.phase === 'off-air' || !state.current) {
      if (state && isSwitching(state) && state.next) {
        return state.phase + ' — up next: ' + trackLabel(state.next);
      }
      return 'off air — oz is not playing';
    }
    var cur = trackLabel(state.current);
    switch (state.phase) {
      case 'announcing':
        return 'announcing — up next: ' +
          (trackLabel(state.next) || '…') + ' · now: ' + cur;
      case 'crossfading':
        return 'crossfading to ' +
          (trackLabel(state.next) || '…') + ' · now: ' + cur;
      case 'paused':
        return 'paused — ' + cur;
      case 'playing':
      case 'idle':
        return 'live — ' + cur;
      default:
        return state.phase + ' — ' + cur;
    }
  }

  // POST /player/radio/queue body. token only when we have one —
  // no token still sends, the server's 401 is the honest answer
  // and the controller surfaces it; never a local skip instead.
  // local queue ids + registry -> queue_tracks objects for
  // station adoption (oz dec 17): the station adopts the full
  // local queue from flat queue_tracks + queue_index on intents.
  function queueTracks(queueIds, tracksById) {
    return (queueIds || []).map(function (id) {
      var t = (tracksById || {})[id] || {};
      return {
        track_id: id,
        title: t.title || id,
        artist: t.artist || '',
        duration_s: t.durationMs ? Math.round(t.durationMs / 1000)
          : (t.duration_s || 0),
      };
    });
  }

  function intentBody(action, opts) {
    opts = opts || {};
    var body = { action: action, origin: opts.origin || 'web' };
    if (opts.track_id) body.track_id = opts.track_id;
    if (opts.title) body.title = opts.title;
    if (opts.artist) body.artist = opts.artist;
    if (opts.duration_s) body.duration_s = opts.duration_s;
    if (Array.isArray(opts.tracks)) body.tracks = opts.tracks;
    // flat queue adoption fields: queue_tracks present (even
    // empty = explicit clear) is distinct from absent.
    if (Array.isArray(opts.queue_tracks)) {
      body.queue_tracks = opts.queue_tracks;
      body.queue_index = typeof opts.queue_index === 'number'
        ? opts.queue_index : -1;
    }
    // explicit target wins server-side over resolving next/prev
    // from heartbeat next_track_id / station history
    if (opts.next_track_id) {
      body.next_track_id = opts.next_track_id;
      if (opts.next_title) body.next_title = opts.next_title;
      if (opts.next_artist) body.next_artist = opts.next_artist;
    }
    if (opts.current_track_id) {
      body.current_track_id = opts.current_track_id;
    }
    if (opts.token) body.token = opts.token;
    return body;
  }

  // what to tell the human when the intent POST fails. every path
  // ends the same: nothing skipped locally, station keeps playing.
  function intentErrorMessage(status) {
    if (status === 401 || status === 403) {
      return 'station refused the skip — log in as oz (settings) to control the station';
    }
    if (status === 404 || status === 501) {
      return 'station queue not live yet — skip not sent, nothing skipped locally';
    }
    if (status === 409) {
      return 'station refused the skip (already switching, or next/previous unknown) — nothing skipped locally';
    }
    if (status === 503) {
      // server may offer fallback:'local'; stream mode never
      // skips realtime (oz dec 17), so we refuse it plainly.
      return 'station announcer unavailable — skip not sent, nothing skipped locally (stream mode never realtime)';
    }
    if (!status) {
      return 'station unreachable — skip not sent, nothing skipped locally';
    }
    return 'station skip failed (http ' + status + ') — nothing skipped locally';
  }

  // local queue mirror (oz dec 17): in stream mode the local
  // queue maintains the same state direct mode would — queuePos
  // on the station's now-playing id, history before current
  // preserved (prev still works). a now-playing id absent from
  // the local queue is added (inserted after the old position).
  // NON-DESTRUCTIVE tail merge (oz dec 17 bug: playing in stream
  // mode cleared the local queue except first+current — the
  // station often only knows current+next, so replacing the tail
  // truncated everything after): station queue tracks appear in
  // order after current, then the remaining local tail entries
  // the station entries didn't consume (multiset merge, so
  // duplicate ids keep their count). empty station queue +
  // advertised next inserts next after current only if it isn't
  // already next, preserving the rest. repeated polls are
  // stable/idempotent. queue unknown (/now fallback): only
  // current/position sync, tail left alone. off-air / no
  // current: unchanged. pure: ids in, ids out; caller
  // synthesizes track-registry entries for absent ids.
  function mirrorQueue(queueIds, queuePos, state) {
    var queue = (queueIds || []).slice();
    var pos = typeof queuePos === 'number' ? queuePos : -1;
    if (!state || !state.current || !state.current.track_id ||
        state.phase === 'off-air') {
      return { queue: queue, queuePos: pos, changed: false,
        added: [] };
    }
    var curId = state.current.track_id;
    var idx = -1;
    for (var i = Math.max(pos, 0); i < queue.length; i++) {
      if (queue[i] === curId) { idx = i; break; }
    }
    if (idx < 0) {
      for (var j = queue.length - 1; j >= 0; j--) {
        if (queue[j] === curId) { idx = j; break; }
      }
    }
    var added = [];
    if (idx < 0) {
      idx = Math.min(Math.max(pos + 1, 0), queue.length);
      queue.splice(idx, 0, curId);
      added.push(state.current);
    }
    if (state.queue_known) {
      var localTail = queue.slice(idx + 1);
      var stationTail = [];
      (state.queue || []).forEach(function (t) {
        stationTail.push(t.track_id);
        added.push(t);
      });
      var tail;
      if (!stationTail.length && state.next && state.next.track_id) {
        // empty station queue + advertised next (heartbeat next):
        // next goes right after current (unless already there),
        // local tail preserved behind it.
        added.push(state.next);
        tail = localTail[0] === state.next.track_id
          ? localTail
          : [state.next.track_id].concat(localTail);
      } else {
        // multiset merge: station tail first, consuming one
        // local occurrence per station entry; whatever local
        // entries remain keep their order behind it.
        var remaining = localTail.slice();
        stationTail.forEach(function (id) {
          var at = remaining.indexOf(id);
          if (at >= 0) remaining.splice(at, 1);
        });
        tail = stationTail.concat(remaining);
      }
      queue = queue.slice(0, idx + 1).concat(tail);
    }
    var changed = idx !== pos || queue.length !== (queueIds || []).length ||
      queue.some(function (id, k) { return id !== queueIds[k]; });
    return { queue: queue, queuePos: idx, changed: changed,
      added: added };
  }

  var Station = {
    PHASES: PHASES,
    parseState: parseState,
    mirrorQueue: mirrorQueue,
    parseTrack: parseTrack,
    isSwitching: isSwitching,
    switchComplete: switchComplete,
    label: label,
    intentBody: intentBody,
    queueTracks: queueTracks,
    intentErrorMessage: intentErrorMessage,
  };
  root.Station = Station;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Station;
  }
})(typeof window !== 'undefined' ? window : globalThis);
