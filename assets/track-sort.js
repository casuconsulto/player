// assets/track-sort.js — basic sort options (oz dec 17, 2026,
// same fields as the deck): none / title / artist / album /
// duration / added (date) / playcount, asc/desc, for the
// library + playlist views and the queue. pure logic only:
// index-player.js owns the dom, persistence, and (stream mode)
// sending the reordered queue to the station. load before
// index-player.js. also require()-able from node tests.
(function (root) {
  'use strict';
  if (root.TrackSort) return;

  var FIELDS = ['none', 'title', 'artist', 'album', 'duration',
    'added', 'playcount'];

  function normalize(pref) {
    pref = pref || {};
    // aliases from the first web cut: default -> none, date -> added
    var field = pref.field === 'default' ? 'none'
      : pref.field === 'date' ? 'added' : pref.field;
    return {
      field: FIELDS.indexOf(field) >= 0 ? field : 'none',
      dir: pref.dir === 'desc' ? 'desc' : 'asc',
    };
  }

  function str(v) {
    return typeof v === 'string' ? v.trim().toLowerCase() : '';
  }

  // sortable value, or null when missing (missing sorts last in
  // both directions — an unknown album/date is not "first").
  function valueOf(track, field) {
    if (!track) return null;
    if (field === 'title') return str(track.title) || null;
    if (field === 'artist') return str(track.artist) || null;
    if (field === 'album') return str(track.album) || null;
    if (field === 'duration') {
      var ms = track.durationMs || track.duration_ms ||
        (track.duration_s ? track.duration_s * 1000 : 0);
      return ms > 0 ? ms : null;
    }
    if (field === 'added') {
      var raw = String(track.createdAt || track.created_at ||
        track.added_at || track.year || '').trim();
      if (!raw) return null;
      // partial dates (yyyy, yyyy-mm) sort by their start;
      // invalid/partial-garbage dates are missing (last, stable),
      // never a fake epoch ordering ahead of real dates.
      var m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(raw);
      if (m) {
        var mo = m[2] ? Number(m[2]) : 1;
        var dy = m[3] ? Number(m[3]) : 1;
        if (mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
        return Date.UTC(Number(m[1]), mo - 1, dy);
      }
      var ts = Date.parse(raw);
      return isFinite(ts) ? ts : null;
    }
    if (field === 'playcount') {
      var n = track.playCount != null ? track.playCount
        : track.play_count != null ? track.play_count
        : track.plays;
      if (n == null) return null; // missing is not a fake zero
      n = Number(n);
      return isFinite(n) && n >= 0 ? n : null;
    }
    return null;
  }

  function cmpValue(a, b) {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  // entries: [{id, orig}] orig = original position, the stable
  // tiebreak and (for the queue) the current track's identity.
  function sortEntries(entries, tracksById, field, dir) {
    var pref = normalize({ field: field, dir: dir });
    var out = (entries || []).slice();
    if (pref.field === 'none') {
      return out.sort(function (a, b) { return a.orig - b.orig; });
    }
    var sign = pref.dir === 'desc' ? -1 : 1;
    return out.sort(function (a, b) {
      var ta = (tracksById || {})[a.id];
      var tb = (tracksById || {})[b.id];
      var va = valueOf(ta, pref.field);
      var vb = valueOf(tb, pref.field);
      if (va === null && vb === null) return a.orig - b.orig;
      if (va === null) return 1;
      if (vb === null) return -1;
      var d = cmpValue(va, vb) * sign;
      if (d) return d;
      // deterministic tiebreaks, always ascending
      d = cmpValue(str(ta && ta.title), str(tb && tb.title));
      if (d) return d;
      d = cmpValue(str(ta && ta.artist), str(tb && tb.artist));
      if (d) return d;
      return a.orig - b.orig;
    });
  }

  function sortIds(ids, tracksById, field, dir) {
    return sortEntries((ids || []).map(function (id, i) {
      return { id: id, orig: i };
    }), tracksById, field, dir).map(function (e) { return e.id; });
  }

  // queue sort: reorder the whole queue, remap queuePos to the
  // current track's new spot (identity by original position, so
  // duplicate ids keep the right occurrence current).
  function sortQueue(ids, queuePos, tracksById, field, dir) {
    var entries = sortEntries((ids || []).map(function (id, i) {
      return { id: id, orig: i };
    }), tracksById, field, dir);
    var pos = queuePos;
    if (typeof queuePos === 'number' && queuePos >= 0) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].orig === queuePos) { pos = i; break; }
      }
    }
    return {
      queue: entries.map(function (e) { return e.id; }),
      queuePos: pos,
    };
  }

  // playlists surface (oz 2026-12-22): track fields (artist/album/
  // duration/playcount) don't apply to playlists themselves. the
  // playlist list sorts by name, track count, or created date
  // (manual playlists carry created_at; system ones may not —
  // missing sorts last in both directions, stable).
  var PLAYLIST_FIELDS = ['none', 'name', 'count', 'created'];

  function normalizePlaylist(pref) {
    pref = pref || {};
    return {
      field: PLAYLIST_FIELDS.indexOf(pref.field) >= 0
        ? pref.field : 'none',
      dir: pref.dir === 'desc' ? 'desc' : 'asc',
    };
  }

  function playlistValue(p, field) {
    if (!p) return null;
    if (field === 'name') return str(p.name) || null;
    if (field === 'count') {
      var n = p.track_count != null ? p.track_count
        : p.trackCount != null ? p.trackCount
        : (p.tracks ? p.tracks.length : null);
      n = n == null ? null : Number(n);
      return n != null && isFinite(n) && n >= 0 ? n : null;
    }
    if (field === 'created') {
      var raw = String(p.created_at || p.createdAt || '').trim();
      if (!raw) return null;
      var ts = Date.parse(raw);
      return isFinite(ts) ? ts : null;
    }
    return null;
  }

  // returns a sorted copy; input order is the 'none' order and
  // the stable tiebreak.
  function sortPlaylists(list, field, dir) {
    var pref = normalizePlaylist({ field: field, dir: dir });
    var out = (list || []).map(function (p, i) {
      return { p: p, orig: i };
    });
    if (pref.field === 'none') {
      return out.map(function (e) { return e.p; });
    }
    var sign = pref.dir === 'desc' ? -1 : 1;
    out.sort(function (a, b) {
      var va = playlistValue(a.p, pref.field);
      var vb = playlistValue(b.p, pref.field);
      if (va === null && vb === null) return a.orig - b.orig;
      if (va === null) return 1;
      if (vb === null) return -1;
      var d = cmpValue(va, vb) * sign;
      if (d) return d;
      d = cmpValue(str(a.p && a.p.name), str(b.p && b.p.name));
      if (d) return d;
      return a.orig - b.orig;
    });
    return out.map(function (e) { return e.p; });
  }

  var TrackSort = {
    FIELDS: FIELDS,
    normalize: normalize,
    valueOf: valueOf,
    sortIds: sortIds,
    sortQueue: sortQueue,
    PLAYLIST_FIELDS: PLAYLIST_FIELDS,
    normalizePlaylist: normalizePlaylist,
    sortPlaylists: sortPlaylists,
  };
  root.TrackSort = TrackSort;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = TrackSort;
  }
})(typeof window !== 'undefined' ? window : globalThis);
