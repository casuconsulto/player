// assets/index-player.js — inline playback, queue, playlists,
// full-screen player, slide-up queue sheet, table rows, long-press
// menu, multi-select, the shared list pager and share-to-remix on the library
// index (and artist/album pages, which carry the same chrome ids, so
// this file works unmodified there). tap settings live on /settings/
// now (their own page, wired by assets/settings.js); this file only
// READS them from localstorage. there is no up-next section on browsing
// pages and no queue list in the full-screen player: the queue lives
// in a bottom sheet (#qsheet) that is hidden unless engaged — tap the
// nav queue item, or the queue button in the full-screen player. the
// sheet shows the FULL queue — played tracks stay visible above the
// current one, clickable to jump back. tapping the mini player opens
// the full-screen player; there is no queue button on the mini player.
// the <audio> element is the streaming engine (progressive playback,
// seeking works, fine on ios safari); js owns the controls and the
// tracking. tapping a track row plays it here instead of opening its
// page — plain clicks only: ctrl/cmd/shift/middle click still open the
// track page, and with js off the links work exactly as before. taps
// during playback never navigate away: the now-bar opens the full-screen
// player, track pages are share targets only.
// tap action (settings, localstorage, per device): replace queue (tap
// clears the queue and plays the view the track sits in, from the
// tapped track on — the view is the list, not the whole page: a section
// group, an artist page, the files list, a playlist, an expanded
// artist row) or add to queue (tap appends just that track, nothing
// playing is interrupted). ctrl/cmd-click on desktop always does the
// other action. a second setting opens the full-screen player on tap
// when a song starts.
// tracking follows the same rules as assets/player.js: a play counts once
// 30 seconds of actual listening have accumulated (or the whole track,
// for tracks under 30 seconds); listened time is raw seconds actually
// played, pause-aware, with a 0–1.5s sanity cap per tick; the play event
// sends only the seconds not already reported as listen deltas, so time is
// never double-counted. deltas go out on pause, track end, track switch
// and pagehide (sendbeacon so the last chunk survives tab close). every
// playback path (play next, multi-select play, shuffle, repeat) flows
// through loadTrack/finishTrack, so seconds are never lost or double-
// counted.
//
// single-page navigation: the player lives in a persistent app shell
// (this script, the <audio> element, the now-bar, the full-screen
// player and the queue sheet all sit outside #spa-content), and in-app
// navigation fetches the target page, swaps #spa-content, and pushStates
// the real url — the audio never stops, the queue never resets. the
// static pages still render server-side with real urls (no-js rule),
// so a direct load, a refresh, or a js-off client gets the full page;
// a refresh mid-play resets the player, as before. back/forward go
// through popstate and re-fetch the same way. listen accounting is
// untouched by navigation: pagehide no longer fires on an in-app move,
// but nothing needs flushing there — playback continues, the counters
// keep accumulating for the same track, and pause / ended / track
// switch still flush exactly as before, so no seconds are lost or
// double-counted. multi-select is cleared on navigation (a selection
// belongs to the page it was made on). the filter input lives in the
// shell and is cleared + hidden on navigation, so a filter typed on
// one page never carries to the next. /add, /settings/, /recaps/ and
// /now/ re-init through their window.__spa* hooks (see afterSwap);
// /add's polling is torn down on leaving, so it never leaks.
// identity: every browser carries a fingerprint sid (localstorage
// player:session) sent with every play/listen/heartbeat event; a
// device logged in as oz (passcode in /settings/) also sends its
// oz token. the server splits personal from visitor on that basis
// (see api/player/stats.js). the now-playing heartbeat
// (postNowPlaying, every 30s while playing + on play/pause/track
// change/pagehide) reports the current track, cover and share url to
// /api/player/now, stored per identity — an oz-token beat writes
// player:now:oz, anything else writes that fingerprint's own key, so
// a visitor can never overwrite oz's now-playing state.
(function () {
  var audio = document.getElementById('player');
  if (!audio) return;
  var SITE_ORIGIN = window.location.origin;

  // ---- /add service: delete downloaded tracks -------------------------
  // the service url is baked into the shell by build.py
  // (window.__addService, in player_chrome). auth is the /add passcode
  // session cookie — the same session the /add page itself uses, and
  // the same probe it uses: GET /api/queue with credentials; 200 means
  // this browser holds a live session, anything else means it doesn't.
  // one probe at load, no retry loop (afterSwap re-probes on in-app
  // navigation, so logging in at /add and coming back flips the flag
  // without a reload). the delete entry is offered only for
  // downloaded tracks (data-added) — seed tracks are never in the
  // service library, so the service would 404 them anyway — and only
  // to a browser that is oz in some way: a live /add session, or a
  // known-oz browser (player:knownOz / player:ozToken, see identity
  // below) whose /add session has died. that second case used to
  // silently drop the entry, which read as "delete is gone"; now the
  // entry stays and tapping it routes to /add/ to log in. a visitor
  // with none of those signals never sees the entry at all. when the
  // session dies mid-visit (401 on delete) the flag flips off, so
  // the entry switches to the log-in route instead of deleting.
  var ADD_SERVICE = (window.__addService || '').replace(/\/+$/, '');
  var addAuthed = false;
  function checkAddAuth() {
    if (!ADD_SERVICE) return;
    fetch(ADD_SERVICE + '/api/queue', { credentials: 'include' })
      .then(function (r) { addAuthed = !!r.ok; refreshTagAffordances(); })
      .catch(function () { addAuthed = false; refreshTagAffordances(); });
  }
  checkAddAuth();
  // may this browser see the delete entry at all? knownOz()/ozToken()
  // are defined with the identity code below; both are function
  // declarations and the keys they read are set before any menu can
  // open, so calling them from here is safe.
  function deleteOffered() {
    return !!ADD_SERVICE && (addAuthed || knownOz() || !!ozToken());
  }
  // tag editing / re-tagging gate (dec 11, 2026): stricter than
  // delete — a live /add session only. known-oz with a dead session
  // sees no edit affordance at all (no login nag); visitors never do.
  // refreshTagAffordances is defined with the tag editor below; it is
  // a function declaration, so calling it from the auth check above
  // (which resolves after the whole script runs) is safe.
  function tagsOffered() {
    return !!ADD_SERVICE && addAuthed;
  }

  // ---- settings (localstorage, per device — a ui preference, not data) --
  // read-only here: the controls live on /settings/ (assets/settings.js).
  var LS_TAP = 'player:tapAction';
  var LS_OPEN = 'player:openPlayer';
  // tap mode: 'replace' (tap clears the queue and plays the view from
  // the tapped track on) or 'add' (tap appends just that track, nothing
  // playing is interrupted). the old 'here' value means the same as
  // 'replace' now, and the old single-song 'replace' is gone — both
  // migrate to 'replace', so no device is left on a dead value.
  var settings = { tap: 'replace', openPlayer: false };
  try {
    var st = window.localStorage.getItem(LS_TAP);
    settings.tap = (st === 'add') ? 'add' : 'replace';
    settings.openPlayer = window.localStorage.getItem(LS_OPEN) === '1';
  } catch (e) { /* private mode: settings just don't persist */ }

  // ---- track registry, built from the list (no extra fetch) --------
  // registerRow is also the hook for rows added after load: /add's live
  // library refresh (assets/add.js) renders new rows into #add-recent
  // and calls window.__playerRegisterRows so they play inline like the
  // build-time rows (the click handler is delegated per ul.tracks, so
  // the tap itself needs no extra wiring). A re-render of an existing
  // id re-points the entry at the new row instead of duplicating it.
  var tracks = {};
  var order = [];
  function addPlusButton(a, id) {
    if (!a.parentNode) return; // detached anchor (full-registry preload): no button yet
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'add-btn';
    b.textContent = '+';
    b.setAttribute('aria-label', 'add to playlist');
    b.setAttribute('title', 'add to playlist');
    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      openChooser([id]);
    });
    a.parentNode.insertBefore(b, a.nextSibling);
  }
  function registerRow(a) {
    var titleEl = a.querySelector('.t-title');
    var clip = a.getAttribute('data-suno-clip') || '';
    var src = a.getAttribute('data-source') || '';
    var t = {
      id: a.getAttribute('data-id'),
      title: titleEl ? titleEl.textContent : a.textContent,
      artist: a.getAttribute('data-artist') || '',
      album: a.getAttribute('data-album') || '',
      cover: a.getAttribute('data-cover') || '',
      durationMs: parseInt(a.getAttribute('data-dur') || '0', 10),
      audioUrl: a.getAttribute('data-url') || '',
      href: a.getAttribute('href'),
      source: src,
      sunoClip: clip,
      onSuno: src === 'suno' || !!clip,
      // downloaded via /add (data-added, baked by build.py from the
      // build-time "added" flag): the only tracks the service library
      // holds, so the only ones deletable from the library ui.
      added: a.getAttribute('data-added') === '1',
      // tag-editor fields (dec 11, 2026): year / track number ride
      // data-* attrs when build.py knows them; lyrics are too big for
      // attrs and arrive via /data.json (lyricsById) instead.
      year: a.getAttribute('data-year') || '',
      createdAt: a.getAttribute('data-created') || '',
      trackNumber: a.getAttribute('data-track') || '',
      // opaque short id (data-short, 8-char base62 of the semantic
      // id): the compact /listen/<short>/ link. the client never
      // derives it — build.py bakes it into the row.
      shortId: a.getAttribute('data-short') || '',
      // local file (stage 3): device-only, blob url, source 'local'.
      // no playlist/share/copy surface — those are server things.
      local: src === 'local',
      link: a,
    };
    if (!t.id || !t.audioUrl) return;
    var existing = tracks[t.id];
    if (existing) {
      // a re-render re-points the entry at the new row — but only when
      // the new anchor is actually in the page. the full-registry
      // preload (ensureFullRegistry) registers every track on detached
      // anchors; letting those steal the link would drop the real rows
      // from visibleIds() (it requires link.isConnected) and break
      // queue building on any page that already had rows.
      if (a.isConnected) existing.link = a;
      existing.title = t.title;
      existing.artist = t.artist;
      existing.album = t.album;
      existing.cover = t.cover;
      existing.durationMs = t.durationMs;
      existing.audioUrl = t.audioUrl;
      existing.href = t.href;
      existing.source = t.source;
      existing.sunoClip = t.sunoClip;
      existing.onSuno = t.onSuno;
      existing.added = t.added;
      if (t.year) existing.year = t.year;
      if (t.createdAt) existing.createdAt = t.createdAt;
      if (t.trackNumber) existing.trackNumber = t.trackNumber;
      existing.shortId = t.shortId;
      existing.local = t.local;
      if (!t.local) addPlusButton(a, t.id);
      return;
    }
    tracks[t.id] = t;
    order.push(t.id);
    if (!t.local) addPlusButton(a, t.id);
  }
  document.querySelectorAll('a.t').forEach(registerRow);
  window.__playerRegisterRows = function (container) {
    if (!container || !container.querySelectorAll) return;
    container.querySelectorAll('a.t').forEach(registerRow);
    if (window.PlayerOffline) window.PlayerOffline.decorateRows(container);
  };

  // ---- elements ------------------------------------------------------
  var nowbar = document.getElementById('nowbar');
  var nbPlay = document.getElementById('nb-play');
  var nbPrev = document.getElementById('nb-prev');
  var nbNext = document.getElementById('nb-next');
  var nbTitle = document.getElementById('nb-title');
  var nbArtist = document.getElementById('nb-artist');
  var nbQpos = document.getElementById('nb-qpos');
  var nbArtImg = document.getElementById('nb-art-img');
  var nbArtPh = document.getElementById('nb-art-ph');
  var plSec = document.getElementById('playlists');
  var plList = document.getElementById('playlist-list');
  var plEmpty = document.getElementById('pl-empty');
  var plName = document.getElementById('pl-name');
  var plCreateBtn = document.getElementById('pl-create-btn');
  var selToggle = document.getElementById('sel-toggle');
  var selbar = document.getElementById('selbar');
  var selCount = document.getElementById('sel-count');
  var selAll = document.getElementById('sel-all');
  var selPlay = document.getElementById('sel-play');
  var selQueue = document.getElementById('sel-queue');
  var selPlaylist = document.getElementById('sel-playlist');
  var selDownload = document.getElementById('sel-download');
  var selTags = document.getElementById('sel-tags');
  var selRetag = document.getElementById('sel-retag');
  var selCancel = document.getElementById('sel-cancel');
  var fsEl = document.getElementById('fs');
  var fsClose = document.getElementById('fs-close');
  var fsTitle = document.getElementById('fs-title');
  var fsArtist = document.getElementById('fs-artist');
  var fsArtTitle = document.getElementById('fs-art-title');
  var fsArtImg = document.getElementById('fs-art-img');
  var fsViz = document.getElementById('fs-viz');
  var fsVizBtn = document.getElementById('fs-viz-btn');
  var fsPlay = document.getElementById('fs-play');
  var fsPrev = document.getElementById('fs-prev');
  var fsNext = document.getElementById('fs-next');
  var fsSeek = document.getElementById('fs-seek');
  var fsElapsed = document.getElementById('fs-elapsed');
  var fsTotal = document.getElementById('fs-total');
  var fsShuffle = document.getElementById('fs-shuffle');
  var fsRepeat = document.getElementById('fs-repeat');
  var fsShare = document.getElementById('fs-share');
  var fsRemix = document.getElementById('fs-remix');
  var fsDownload = document.getElementById('fs-download');
  var fsCopy = document.getElementById('fs-copy');
  var fsLyrics = document.getElementById('fs-lyrics');
  var fsLyricsText = document.getElementById('fs-lyrics-text');
  var fsQueueBtn = document.getElementById('fs-queue-btn');
  var qsEl = document.getElementById('qsheet');
  var qsBackdrop = document.getElementById('qs-backdrop');
  var qsClose = document.getElementById('qs-close');
  var qsOpenPlayer = document.getElementById('qs-open-player');
  var qsClear = document.getElementById('qs-clear');
  var qsNow = document.getElementById('qs-now');
  var qsList = document.getElementById('qs-list');
  var navQueue = document.getElementById('nav-queue');
  var navToggle = document.getElementById('nav-toggle');
  var ctxEl = document.getElementById('ctx');
  var toastEl = document.getElementById('toast');
  var filterInput = document.getElementById('filter');
  var filterWrap = document.getElementById('filter-wrap');
  var filterBtn = document.getElementById('filter-btn');
  var moreSelect = document.getElementById('more-select');
  var moreMenu = document.getElementById('more-menu');
  // (no nav-menu element any more: the hamburger is the #nav-toggle
  // checkbox drawer, closed by closeDrawer() in closeMenus.)
  var chooser = null;

  // close the header menus (the 3-dot <details>, and the hamburger
  // side drawer, whose state is the #nav-toggle checkbox — unchecking
  // it slides the drawer back out). the drawer label itself is
  // excluded from the outside-tap handler below, so opening it via
  // the label is never immediately undone by this.
  function closeDrawer() {
    if (navToggle) navToggle.checked = false;
  }
  function closeMenus() {
    if (moreMenu) moreMenu.removeAttribute('open');
    closeDrawer();
  }

  // ---- state ---------------------------------------------------------
  var queue = [];      // track ids in play order
  var queuePos = -1;   // index into queue of the current track
  var currentId = null;
  var listened = 0;    // raw seconds actually played, current load
  var reported = 0;    // seconds already sent to the server
  var logged = false;  // play event sent for this load
  var lastTime = null; // currenttime at the last timeupdate while playing
  var fsScrubbing = false;
  var shuffleOn = false;
  var baseQueue = null; // queue order before shuffle, restored on toggle-off
  var repeatMode = 'off'; // off | all | one
  // sort options (oz dec 17): library/playlist + queue, persisted
  // per surface like the tap settings. pure logic: track-sort.js.
  function loadSortPref(key) {
    try {
      var raw = window.localStorage.getItem(key);
      return window.TrackSort
        ? TrackSort.normalize(raw ? JSON.parse(raw) : null)
        : { field: 'none', dir: 'asc' };
    } catch (e) { return { field: 'none', dir: 'asc' }; }
  }
  var sortPref = loadSortPref('player:sort');
  var queueSortPref = loadSortPref('player:queueSort');
  // playlists surface sorts playlists, not tracks (oz 2026-12-22):
  // name / track count / created, own persisted pref.
  var playlistSortPref = (function () {
    try {
      var raw = window.localStorage.getItem('player:playlistSort');
      return window.TrackSort
        ? TrackSort.normalizePlaylist(raw ? JSON.parse(raw) : null)
        : { field: 'none', dir: 'asc' };
    } catch (e) { return { field: 'none', dir: 'asc' }; }
  })();
  // queue multi-select (oz dec 17): shift/ctrl-click queue rows,
  // Delete removes. keys are "idx:id" so a stale selection from
  // before a queue change can't delete the wrong track.
  var queueSelected = {};
  var queueSelectAnchor = -1;
  var selecting = false;
  var selected = {};   // id -> true, in multi-select mode
  var lpTimer = null;  // long-press timer
  var lpFired = false; // a long-press just fired; swallow the next click
  var ctxId = null;
  var toastTimer = null;

  // ---- crossfade decks (dec 12, 2026) -------------------------------
  // two decks swap roles: `audio` always names the ACTIVE deck, so
  // every existing reference (now-bar, fs, queue, media session,
  // accounting, viz shadow) follows the incoming track from fade
  // start. deckB is created lazily on first fade. the outgoing
  // deck keeps playing under its gain ramp, then pauses; its
  // events are ignored by the wireAudioEvents guard (el !== audio).
  // accounting: finishTrack() flushes the outgoing track before
  // the swap, counters reset for the incoming — a track faded out
  // early counts exactly per the existing 30s rule, no double
  // count on swap. media-session metadata updates at fade start
  // (loadTrack's updateMediaSession runs on the incoming track).
  var deckB = null;
  var fading = null; // {outEl, timer} while a fade is in flight
  var xfadeFiredKey = null; // queuePos+id the natural fade fired for
  function otherDeck() {
    if (!deckB) {
      deckB = new Audio();
      deckB.id = 'player-b';
      deckB.crossOrigin = 'anonymous';
      deckB.preload = 'auto';
      wireAudioEvents(deckB);
    }
    return audio === deckB ? document.getElementById('player') : deckB;
  }
  function cancelFade() {
    if (!fading) return;
    clearTimeout(fading.timer);
    var out = fading.outEl;
    fading = null;
    try { out.pause(); } catch (e) {}
    if (window.PlayerAudio) {
      window.PlayerAudio.setDeckLevel(out, 1);
      window.PlayerAudio.setDeckLevel(audio, 1);
    }
  }
  function xfadeSettings() {
    if (!window.PlayerAudio) return { on: false, secs: 0 };
    var st = window.PlayerAudio.settings();
    return { on: st.xfadeOn && st.xfadeSecs > 0, secs: st.xfadeSecs };
  }

  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  // play/pause is icons in both places now — the now-bar and the
  // full-screen player — so one shared swap keeps the two in sync;
  // there is no second state to drift. shuffle/repeat live only in
  // the full-screen player: the bar is a compact strip and prev /
  // play / next is all it carries.
  // <svg> elements have no `hidden` IDL attribute: assigning `.hidden`
  // only sets a JS expando and never touches the content attribute, so
  // the CSS `[hidden]{display:none!important}` never matches. the play/
  // pause glyphs (and the mini-player art placeholder) are SVGs, so set
  // or remove the attribute instead. HTML elements keep using `.hidden`.
  function setSvgHidden(el, val) {
    if (val) el.setAttribute('hidden', '');
    else el.removeAttribute('hidden');
  }
  function updatePlayIcons() {
    var playing = !audio.paused;
    var icPlay, icPause;
    if (nbPlay) {
      icPlay = nbPlay.querySelector('.ic-play');
      icPause = nbPlay.querySelector('.ic-pause');
      if (icPlay) setSvgHidden(icPlay, playing);
      if (icPause) setSvgHidden(icPause, !playing);
      nbPlay.setAttribute('aria-label', playing ? 'pause' : 'play');
    }
    if (fsPlay) {
      icPlay = fsPlay.querySelector('.ic-play');
      icPause = fsPlay.querySelector('.ic-pause');
      if (icPlay) setSvgHidden(icPlay, playing);
      if (icPause) setSvgHidden(icPause, !playing);
      fsPlay.setAttribute('aria-label', playing ? 'pause' : 'play');
    }
  }
  function setButtons(state) {
    updatePlayIcons();
  }
  // the mini-player art: the track's cover when it has one, the disc
  // placeholder otherwise — the same rule as the full-screen art panel.
  function updateNbArt() {
    var t = currentId && tracks[currentId];
    if (!nbArtImg && !nbArtPh) return;
    if (t && t.cover) {
      if (nbArtImg) { nbArtImg.src = t.cover; nbArtImg.hidden = false; }
      if (nbArtPh) setSvgHidden(nbArtPh, true);
    } else {
      if (nbArtImg) { nbArtImg.hidden = true; nbArtImg.removeAttribute('src'); }
      if (nbArtPh) setSvgHidden(nbArtPh, false);
    }
  }
  // queue position chip: current spot / total in the queue (1-based).
  // hidden when there is no queue to be in.
  function updateNbQpos() {
    if (!nbQpos) return;
    if (queuePos < 0 || !queue || !queue.length) { nbQpos.hidden = true; return; }
    nbQpos.textContent = (queuePos + 1) + ' / ' + queue.length;
    nbQpos.hidden = false;
  }
  // play() with the rejection surfaced, never swallowed: a first
  // tap that the browser blocks (autoplay policy, interrupted
  // load) used to read as a dead play button — no sound, no
  // message (malcom dec 19 2026). icons resync from the element.
  function playDeck() {
    // resume-on-play, centrally (dec 22, 2026): with crossfade/eq on,
    // a suspended audiocontext plays silence while the playhead
    // advances (oz, mente positiva). every play path funnels here,
    // so ensureDeck (which resumes the context) runs here too —
    // toggle/loadTrack already did, resumeCurrent/mediasession
    // didn't.
    if (window.PlayerAudio) window.PlayerAudio.ensureDeck(audio, 'playDeck');
    var p;
    try { p = audio.play(); } catch (e) { p = Promise.reject(e); }
    if (p && p.catch) p.catch(function () {
      updatePlayIcons();
      showToast('play was blocked — tap play again');
    });
    return p;
  }
  function toggle() {
    if (!currentId) return;
    if (audio.paused) {
      if (window.PlayerAudio) window.PlayerAudio.ensureDeck(audio, 'play toggle');
      playDeck();
    } else {
      cancelFade(); // pausing mid-fade ends the fade, incoming stays
      audio.pause();
    }
  }
  window.__playerToast = function (msg) { showToast(msg); };
  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 2500);
  }

  // ---- shared-session flag -------------------------------------------
  // entry-based visitor signal, subordinate to login identity
  // (oz dec 19 2026: undo the play-url segregation — who is logged
  // in decides whose listen it is, not which url they came in on).
  // a session that starts on a direct link (/listen/, /playlist/,
  // /track/, or ?playing=<id>) carries via:'share' on its play
  // events and listen deltas ONLY while no oz token is held: a
  // visitor through a share link stays in the server's `shared`
  // segment, but oz opening his own share link on a logged-in
  // device counts personal, and logging in mid-session flips
  // later events personal too. the flag lives in memory for the
  // session — it survives spa navigation from a share page into
  // the library — and in sessionStorage as belt-and-braces for a
  // refresh; eventVia() re-checks the token at record time.
  var SHARED_KEY = 'player:viaShare';
  var viaShare = false;
  try {
    if (window.sessionStorage.getItem(SHARED_KEY) === '1') viaShare = true;
  } catch (e) { /* private mode: memory only */ }
  if (!viaShare) {
    var entryPath = window.location.pathname || '';
    var playingParam = '';
    try { playingParam = new URLSearchParams(window.location.search).get('playing') || ''; } catch (e) { playingParam = ''; }
    if (/^\/(listen|playlist|track)\//.test(entryPath) || playingParam) viaShare = true;
    if (viaShare) {
      try { window.sessionStorage.setItem(SHARED_KEY, '1'); } catch (e) { /* private mode */ }
    }
  }
  // the via stamped on an event right now: share-entry AND not
  // logged in as oz. ozToken is a hoisted function declaration
  // below, so calling it here is safe.
  function eventVia() {
    return viaShare && !ozToken() ? 'share' : undefined;
  }

  // ---- identity (fingerprint + oz login) ---------------------------
  // every browser gets a fingerprint session: a random uuid minted
  // once client-side, stored in localstorage (player:session), sent
  // with every play/listen/heartbeat event as `sid`. it identifies a
  // browser, not a person — no server registration needed for it.
  // a device logged in as oz (passcode in /settings/, see
  // assets/settings.js) also carries a token (localstorage
  // player:ozToken), sent as `oztoken`. the server decides what an
  // event is: a valid oz token (or no identity fields at all — legacy
  // pre-identity events, all oz) is personal; a fingerprint sid with
  // no valid token is a visitor. the token itself is never logged.
  var SID_KEY = 'player:session';
  var OZ_TOKEN_KEY = 'player:ozToken';
  function mintSid() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch (e) { /* fall through */ }
    var hex = '0123456789abcdef';
    var s = '';
    for (var i = 0; i < 32; i++) s += hex[Math.floor(Math.random() * 16)];
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20, 32);
  }
  var sessionId = '';
  try {
    sessionId = window.localStorage.getItem(SID_KEY) || '';
    if (!sessionId) {
      sessionId = mintSid();
      window.localStorage.setItem(SID_KEY, sessionId);
    }
  } catch (e) {
    // private mode: no persistence — mint a per-load id instead.
    if (!sessionId) sessionId = mintSid();
  }
  // device session tag (dec 13, docs/session-targeting.md): launch
  // url ?device=desktop&label=desktop-remote persists + strips;
  // settings editor writes the same key. untagged class by ua.
  var DEVICE_KEY = 'player:device';
  function deviceTag() {
    var tag = null;
    try { tag = JSON.parse(window.localStorage.getItem(DEVICE_KEY) || 'null'); } catch (e) {}
    try {
      var q = new URLSearchParams(window.location.search);
      if (q.get('device') || q.get('label')) {
        tag = { device_class: q.get('device') || (tag && tag.device_class),
                label: q.get('label') || (tag && tag.label) };
        window.localStorage.setItem(DEVICE_KEY, JSON.stringify(tag));
        q.delete('device'); q.delete('label');
        var qs = q.toString();
        window.history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
      }
    } catch (e) {}
    var cls = tag && ['desktop', 'mobile', 'web'].indexOf(tag.device_class) >= 0
      ? tag.device_class
      : (/iphone|ipad|android|mobile/i.test(navigator.userAgent) ? 'mobile' : 'web');
    return { device_class: cls, label: (tag && tag.label) || cls };
  }
  var device = deviceTag();
  window.__playerDevice = { tag: function () { return device; }, sid: function () { return sessionId; } };
  // auto-login handoff (dec 13, 2026): the desktop remote launches
  // this window at /#oz-handoff=<code>, a 60s single-use code minted
  // from its oz token (api/player/_handoff.js). fragment, so the
  // code never reaches server logs; strip it before anything else,
  // exchange it, store the session like a passcode login would.
  (function handoffLogin() {
    var m = /[#&]oz-handoff=([0-9a-f]{32})/.exec(window.location.hash || '');
    if (!m) return;
    try {
      window.history.replaceState(null, '',
        window.location.pathname + window.location.search);
    } catch (e) { /* fragment stays; code is single-use anyway */ }
    fetch('/api/player/handoff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: m[1] }),
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok && j.token) {
        try {
          window.localStorage.setItem(OZ_TOKEN_KEY, j.token);
          window.localStorage.setItem('player:knownOz', '1');
        } catch (e) { /* private mode: session won't persist */ }
        // reload so oz-only ui + identity pick the session up cleanly;
        // the fragment is already stripped, so this cannot loop.
        window.location.reload();
      } else if (window.__playerToast) {
        window.__playerToast('auto-login failed -- log in from settings');
      }
    }).catch(function () {
      if (window.__playerToast)
        window.__playerToast('auto-login failed -- log in from settings');
    });
  })();
  function ozToken() {
    try { return window.localStorage.getItem(OZ_TOKEN_KEY) || ''; }
    catch (e) { return ''; }
  }
  // identity fields for an event payload: always the fingerprint;
  // the oz token only when this device holds one.
  function identityFields() {
    var f = { sid: sessionId };
    var tok = ozToken();
    if (tok) f.oztoken = tok;
    return f;
  }

  // ---- known-oz login prompt -----------------------------------------
  // when this browser has logged in as oz before (localstorage
  // player:knownOz, set on any successful login in /settings/ or
  // /remote/), and it currently holds no oz token, offer to log in —
  // never auto-login. the prompt is a dismissible banner under the
  // topbar, shown at most once per browser session, and never on
  // /settings/ itself (the passcode form is right there). logging out
  // deliberately does NOT clear the flag: the offer is the point.
  var KNOWN_OZ_KEY = 'player:knownOz';
  var OZ_PROMPT_SHOWN_KEY = 'player:ozPromptShown';
  function knownOz() {
    try { return window.localStorage.getItem(KNOWN_OZ_KEY) === '1'; } catch (e) { return false; }
  }
  function hideOzPrompt() {
    var el = document.getElementById('oz-prompt');
    if (el) el.hidden = true;
  }
  function maybeShowOzPrompt() {
    var el = document.getElementById('oz-prompt');
    if (!el || ozToken() || !knownOz()) return;
    try { if (window.sessionStorage.getItem(OZ_PROMPT_SHOWN_KEY)) return; } catch (e) {}
    if ((window.location.pathname || '').indexOf('/settings/') === 0) return;
    el.hidden = false;
    try { window.sessionStorage.setItem(OZ_PROMPT_SHOWN_KEY, '1'); } catch (e) {}
  }
  (function () {
    var go = document.getElementById('oz-prompt-go');
    if (go) go.addEventListener('click', function () { hideOzPrompt(); spaNavigate('/settings/', true); });
    var x = document.getElementById('oz-prompt-x');
    if (x) x.addEventListener('click', hideOzPrompt);
  })();
  maybeShowOzPrompt();

  // ---- tracking (same semantics as assets/player.js) -----------------
  function playThreshold() {
    var t = currentId && tracks[currentId];
    var ms = t ? t.durationMs : 0;
    if (!ms || ms <= 0) return 30;
    return Math.min(30, ms / 1000);
  }
  function postListen(beacon) {
    var delta = Math.round(listened) - reported;
    if (delta < 1 || !currentId) return;
    reported += delta;
    // event-sourced (dec 11, 2026): the delta goes to the outbox
    // (assets/event-outbox.js) and syncs to /api/player/events;
    // offline/flaky listens are queued, not lost. the beacon flag
    // is legacy — the outbox flushes on pagehide itself.
    if (window.PlayerEvents) {
      var lt = tracks[currentId];
      window.PlayerEvents.record({
        type: 'listen', track_id: currentId, listened_seconds: delta,
        via: eventVia(),
        title: lt && lt.local ? lt.title : undefined,
        artist: lt && lt.local ? lt.artist : undefined,
      });
    }
  }
  function logPlay() {
    if (logged || !currentId) return;
    logged = true;
    // send only the seconds not already reported as listen deltas, so the
    // play event never double-counts time the server already has.
    var delta = Math.round(listened) - reported;
    reported = Math.round(listened);
    if (window.PlayerEvents) {
      var pt = tracks[currentId];
      window.PlayerEvents.record({
        type: 'play', track_id: currentId, listened_seconds: delta,
        via: eventVia(),
        title: pt && pt.local ? pt.title : undefined,
        artist: pt && pt.local ? pt.artist : undefined,
      });
    }
  }
  function maybeLogPlay() {
    if (!logged && listened >= playThreshold()) logPlay();
  }
  function finishTrack() {
    // flush the tail + play check + listen delta before a switch or at
    // track end, exactly like 'ended' on track pages.
    if (!currentId) return;
    if (lastTime !== null && !audio.paused) {
      var tail = audio.currentTime - lastTime;
      if (tail >= 0 && tail <= 1.5) listened += tail;
    }
    lastTime = null;
    maybeLogPlay();
    postListen(false);
    // automatic cache (dec 22, 2026): a finished play that was
    // listened to at least halfway earns a background copy on
    // this device; a cached track's lru stamp refreshes here.
    if (window.PlayerOffline && window.PlayerOffline.notePlayed &&
        tracks[currentId]) {
      window.PlayerOffline.notePlayed(tracks[currentId], listened);
    }
  }

  // ---- now-playing heartbeat -----------------------------------------
  // what oz is playing right now, for external readers (the /np irc
  // command): the player reports its state to /api/player/now on
  // play, on pause, on track change, and every 30s while playing. the
  // heartbeat carries the same identity as play/listen events — the
  // fingerprint sid, plus the oz token when this device holds one —
  // and the server stores the state per identity: an oz-token beat
  // writes player:now:oz, anything else writes that fingerprint's own
  // player:now:<sid> key. a fingerprint heartbeat can never overwrite
  // oz's state, so a visitor browsing the library (or a share link)
  // can never look like oz. the track's cover art rides along
  // (cover_url, null when the track has none) and its share url
  // (/listen/<id>/), so a reader can show the art and link the track.
  // a final paused beat goes out on pagehide (sendbeacon) so a closed
  // tab flips to paused at once instead of waiting out the ~90s
  // staleness window on the read side.
  var NOW_BEAT_MS = 30000;
  var nowStartedAt = null; // iso, when the current track started
  var nowTimer = null;
  function postNowPlaying(beacon, playingOverride) {
    if (!currentId) return;
    var t = tracks[currentId];
    var playing = (typeof playingOverride === 'boolean') ? playingOverride : !audio.paused;
    var duration = (audio.duration && isFinite(audio.duration)) ? audio.duration
      : (t && t.durationMs ? t.durationMs / 1000 : 0);
    var payload = {
      track_id: currentId,
      is_playing: playing,
      position: Math.round(audio.currentTime * 10) / 10,
      duration: Math.round(duration * 10) / 10,
      started_at: nowStartedAt,
      cover_url: (t && t.cover) ? t.cover : null,
      title: t ? t.title : undefined,
      artist: t ? t.artist : undefined,
      source: t ? t.source : undefined,
      listen_url: t && t.local ? '/local/' : '/listen/' + currentId + '/',
      // queue/shuffle/repeat ride along for the /remote/ page (the
      // state it renders): 1-based position, total, shuffle on/off,
      // repeat mode. additive — the /np reader ignores them.
      queue_position: queuePos >= 0 ? queuePos + 1 : null,
      queue_total: queue.length,
      shuffle: shuffleOn,
      repeat: repeatMode,
    };
    // next_track_id (dec 17 2026): what a skip/crossfade will take,
    // so the radio station can pre-generate the dj announce and
    // resolve action:'next' intents. repeat-one announces nothing.
    var nextId = null;
    if (repeatMode !== 'one' && queuePos >= 0) {
      if (queuePos + 1 < queue.length) nextId = queue[queuePos + 1];
      else if (repeatMode === 'all' && queue.length > 1) nextId = queue[0];
    }
    if (nextId && nextId !== currentId && tracks[nextId]) {
      payload.next_track_id = nextId;
      payload.next_title = tracks[nextId].title;
      payload.next_artist = tracks[nextId].artist;
    }
    var idf = identityFields();
    payload.sid = idf.sid;
    payload.device_class = device.device_class;
    payload.label = device.label;
    if (idf.oztoken) payload.oztoken = idf.oztoken;
    var body = JSON.stringify(payload);
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon('/api/player/now', new Blob([body], { type: 'application/json' }));
    } else {
      fetch('/api/player/now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
      }).catch(function () {});
    }
  }
  function stopNowHeartbeat() {
    if (nowTimer) { clearInterval(nowTimer); nowTimer = null; }
  }
  function startNowHeartbeat() {
    stopNowHeartbeat();
    nowTimer = setInterval(function () { postNowPlaying(false); }, NOW_BEAT_MS);
  }

  // ---- media session (ios control center / lock screen) --------------
  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler('play', function () { audio.play().catch(function () {}); });
      navigator.mediaSession.setActionHandler('pause', function () { audio.pause(); });
      navigator.mediaSession.setActionHandler('previoustrack', function () { playPrev(); });
      navigator.mediaSession.setActionHandler('nexttrack', function () { playNext(); });
      // seek: the player has a seek bar (now-bar + full-screen), so a
      // system seek maps onto it. no seekbackward/seekforward: the
      // player has no ±10s buttons to map them to.
      navigator.mediaSession.setActionHandler('seekto', function (details) {
        if (details && typeof details.seekTime === 'number') {
          audio.currentTime = details.seekTime;
          lastTime = audio.currentTime;
        }
      });
    } catch (e) { /* best-effort */ }
  }
  function updateMediaSession(t) {
    if (!('mediaSession' in navigator) || !t) return;
    try {
      // artwork: the track's cover when it has one (an /add download
      // or a suno seed track — soundcloud seeds have no art), else the
      // app icon. without artwork the lock screen / control center
      // shows a blank tile.
      var artwork = t.cover
        ? [{ src: t.cover }]
        : [{ src: '/assets/icon-512.png', sizes: '512x512' }];
      navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album || 'la.playa', artwork: artwork });
    } catch (e) {}
  }
  function setPlaybackState() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
    } catch (e) {}
  }

  // ---- queue / playback ----------------------------------------------
  function rowInContext(li) {
    // in the current list: not filter-hidden, and inside an open
    // <details> when nested in one (a suno group on the index, a
    // playlist's track expander on /playlists/). paged-out rows are
    // still in context — they are part of the list, just not on the
    // current page, so a tap still queues the whole view.
    if (!li || li.style.display === 'none') return false;
    var d = li.closest('details');
    if (d) return !!d.open;
    return true; // flat list (artist page)
  }
  function visibleIds() {
    return order.filter(function (id) {
      var t = tracks[id];
      if (!t || !t.link || !t.link.isConnected) return false;
      return rowInContext(t.link.closest('li'));
    });
  }
  function markPlayingRow() {
    document.querySelectorAll('li.playing').forEach(function (li) {
      li.classList.remove('playing');
    });
    var t = currentId && tracks[currentId];
    if (t && t.link) {
      var li = t.link.closest('li');
      // marker only: a track advancing onto another page does not
      // yank the pager away from wherever the user is browsing.
      if (li) li.classList.add('playing');
    }
  }
  // ---- offline downloads (stage 3) --------------------------------
  // actions call assets/offline.js; progress is a toast (real bytes
  // for one track, n/total for a batch). large batches confirm
  // first — an artist page can be hundreds of tracks.
  function downloadTracks(ids) {
    if (!window.PlayerOffline) {
      showToast('offline downloads are not available in this browser');
      return;
    }
    var list = ids.map(function (id) { return tracks[id]; })
      .filter(function (t) { return t && !t.local; });
    if (!list.length) { showToast('nothing to download'); return; }
    var fresh = list.filter(function (t) {
      return !window.PlayerOffline.isDownloaded(t.id);
    });
    if (!fresh.length) {
      showToast(list.length === 1
        ? 'already saved for offline'
        : 'all ' + list.length + ' already saved for offline');
      return;
    }
    if (fresh.length > 25 && !window.confirm(
        'download ' + fresh.length + ' tracks for offline? ' +
        'that is roughly ' + Math.round(fresh.length * 5.4) +
        ' mb on this device.')) return;
    showToast('downloading ' + fresh.length + ' track' +
      (fresh.length === 1 ? '' : 's') + '…');
    window.PlayerOffline.downloadMany(fresh, function (p) {
      if (fresh.length === 1 && p.bytes) {
        showToast('downloading "' + p.track.title + '" — ' +
          Math.round(p.got / p.bytes * 100) + '%');
      } else if (p.got === 0) {
        showToast('downloading ' + (p.index + 1) + '/' + p.total +
          ' — "' + p.track.title + '"');
      }
    }).then(function (res) {
      showToast('saved ' + res.downloaded + ' track' +
        (res.downloaded === 1 ? '' : 's') + ' for offline' +
        (res.skipped ? ' (' + res.skipped + ' already saved)' : ''));
    }).catch(function (err) {
      showToast(err && err.message ? err.message : 'download failed');
    });
  }
  function availableOffline(id) {
    var t = tracks[id];
    if (!t) return false;
    if (t.local) return true;
    return !!(window.PlayerOffline &&
      (window.PlayerOffline.isDownloaded(id) ||
       (window.PlayerOffline.isCached &&
        window.PlayerOffline.isCached(id))));
  }

  function loadTrack(id, autoplay) {
    var t = tracks[id];
    if (!t) return;
    // offline: skip what is not on the device instead of stalling
    // on a dead load (spec §3.3). advance through the queue to the
    // next saved/local track; none left -> toast and stop.
    if (!navigator.onLine && !availableOffline(id)) {
      var nextPos = -1;
      for (var qi = queuePos + 1; qi < queue.length; qi++) {
        if (availableOffline(queue[qi])) { nextPos = qi; break; }
      }
      showToast('"' + t.title + '" is not available offline');
      if (nextPos >= 0 && autoplay) {
        queuePos = nextPos;
        loadTrack(queue[queuePos], true);
      }
      return;
    }
    // crossfade (dec 12): when enabled and something is actually
    // playing, the incoming track loads on the other deck and the
    // gains ramp equal-power. triggerable at any point — natural
    // end (timeupdate below), next/prev, tap-to-play all land here.
    // any failure to build the graph falls through to the hard cut.
    var xf = xfadeSettings();
    var canFade = autoplay && xf.on && currentId && id !== currentId
      && !audio.paused && window.PlayerAudio;
    if (canFade) {
      var incoming = otherDeck();
      var outgoing = audio;
      if (window.PlayerAudio.ensureDeck(outgoing, 'crossfade')
          && window.PlayerAudio.ensureDeck(incoming, 'crossfade')) {
        cancelFade();
        finishTrack();
        stopNowHeartbeat();
        audio = incoming;
        currentId = id;
        xfadeFiredKey = null;
        nowStartedAt = new Date().toISOString();
        listened = 0; reported = 0; logged = false; lastTime = null;
        audio.src = t.audioUrl;
        audio.load();
        if (nbTitle) nbTitle.textContent = t.title;
        if (nbArtist) nbArtist.textContent = t.artist;
        updateNbArt();
        updateNbQpos();
        if (nowbar) nowbar.hidden = false;
        markPlayingRow();
        updateMediaSession(t);
        renderFS();
        postNowPlaying(false);
        postLaPlayaState();
        playDeck();
        if (window.PlayerAudio.fade(outgoing, incoming, xf.secs)) {
          fading = { outEl: outgoing, timer: setTimeout(function () {
            fading = null;
            try { outgoing.pause(); } catch (e) {}
            window.PlayerAudio.setDeckLevel(outgoing, 1);
            window.PlayerAudio.setDeckLevel(incoming, 1);
          }, xf.secs * 1000 + 100) };
        } else {
          try { outgoing.pause(); } catch (e) {}
        }
        return;
      }
    }
    cancelFade();
    finishTrack();
    stopNowHeartbeat();
    currentId = id;
    xfadeFiredKey = null;
    nowStartedAt = new Date().toISOString();
    listened = 0; reported = 0; logged = false; lastTime = null;
    if (window.PlayerAudio) {
      window.PlayerAudio.ensureDeck(audio, 'loadTrack');
      window.PlayerAudio.setDeckLevel(audio, 1);
    }
    audio.src = t.audioUrl;
    audio.load();
    if (nbTitle) nbTitle.textContent = t.title;
    if (nbArtist) nbArtist.textContent = t.artist;
    updateNbArt();
    updateNbQpos();
    if (nowbar) nowbar.hidden = false;
    markPlayingRow();
    updateMediaSession(t);
    renderFS();
    postNowPlaying(false);
    postLaPlayaState();
    if (autoplay) playDeck();
  }
  // the "view" a tapped track sits in: the list its row belongs to —
  // a section group, an artist page, the files list, a playlist, or an
  // expanded artist row (its own nested ul). visibleIds() is page-wide,
  // so tapping a suno track with the yung innanet group open would
  // queue the suno remainder plus the whole yung section after it.
  // scoping to the row's own ul keeps the queue inside the view.
  function visibleIdsInView(id) {
    var t = tracks[id];
    var ul = t && t.link ? t.link.closest('ul') : null;
    if (!ul) return visibleIds();
    return order.filter(function (oid) {
      var ot = tracks[oid];
      if (!ot || !ot.link || !ot.link.isConnected) return false;
      if (ot.link.closest('ul') !== ul) return false;
      return rowInContext(ot.link.closest('li'));
    });
  }
  function playFromList(id) {
    var vis = visibleIdsInView(id);
    var i = vis.indexOf(id);
    queue = i < 0 ? [id] : vis.slice(i);
    queuePos = 0;
    baseQueue = null;
    shuffleOn = false;
    // stream mode + oz token: play-track intent carrying the new
    // local queue (queue_tracks + queue_index 0); the station
    // adopts it and switches with announce+crossfade. no token:
    // existing direct behavior stands (visitor tap plays direct).
    if (stationControl()) {
      renderQueueSheet();
      updateNbQpos();
      radioSendIntent('play-track', { targetId: id, targetIdx: 0 });
      return;
    }
    loadTrack(id, true);
  }
  function handleTap(id, alt) {
    // double-clicking (or tapping) the currently playing track
    // resumes it — never queues a new copy, never restarts the
    // queue (oz dec 17). first click must already resume, or the
    // double-click's first half does the damage.
    if (isCurrentTrack(id)) { resumeCurrent(); return; }
    // alt (ctrl/cmd-click on desktop) always does the other action.
    var mode = alt ? (settings.tap === 'add' ? 'replace' : 'add') : settings.tap;
    if (mode === 'add') {
      addToQueue(id);
      var t = tracks[id];
      showToast('added "' + (t && t.title ? t.title : id) + '" to the queue.');
    } else {
      playFromList(id);
      if (settings.openPlayer) openFS();
    }
  }
  function playNextItem(id) {
    // context menu "play next": right after the current track.
    if (stationControl()) {
      if (queuePos < 0) { playFromList(id); return; }
      queue.splice(queuePos + 1, 0, id);
      renderFS();
      renderQueueSheet();
      radioSendIntent('queue-next', { tracks: [id] });
      return;
    }
    if (!currentId) { playFromList(id); return; }
    queue.splice(queuePos + 1, 0, id);
    renderFS();
  }
  function addToQueue(id) {
    if (stationControl()) {
      if (queuePos < 0 && !(stationState && stationState.current)) {
        queue = [id];
        queuePos = 0;
        renderQueueSheet();
        updateNbQpos();
        radioSendIntent('play-track', { targetId: id, targetIdx: 0 });
        return;
      }
      queue.push(id);
      renderFS();
      renderQueueSheet();
      radioSendIntent('queue-add', { tracks: [id] });
      return;
    }
    if (!currentId) {
      queue = [id];
      queuePos = 0;
      loadTrack(id, false);
      return;
    }
    queue.push(id);
    renderFS();
  }
  function playNext() {
    if (stationControl()) { radioSendIntent('next'); return; }
    if (queuePos < 0) return;
    if (queuePos + 1 < queue.length) {
      queuePos += 1;
      loadTrack(queue[queuePos], true);
    } else if (repeatMode === 'all' && queue.length) {
      queuePos = 0;
      loadTrack(queue[0], true);
    } else {
      audio.pause();
    }
  }
  function playPrev() {
    if (stationControl()) { radioSendIntent('prev'); return; }
    if (!currentId) return;
    if (audio.currentTime > 3) {
      // restart: same load, counters keep going, no second play.
      audio.currentTime = 0;
      lastTime = audio.currentTime;
      return;
    }
    if (queuePos > 0) {
      queuePos -= 1;
      loadTrack(queue[queuePos], true);
    } else {
      audio.currentTime = 0;
      lastTime = audio.currentTime;
    }
  }
  function stopTrack() {
    // stop is new: there was no stop concept before. pause AND rewind
    // to the start of the track. currentTime goes first so the pause
    // event posts the stopped position (0); the position display is
    // reset directly so it reads 0:00 at once instead of waiting for
    // the next timeupdate. the pause event flips the play icons.
    if (!currentId) return;
    cancelFade();
    audio.currentTime = 0;
    lastTime = 0;
    if (!fsScrubbing && fsSeek) fsSeek.value = 0;
    if (fsElapsed) fsElapsed.textContent = fmt(0);
    audio.pause();
  }
  function toggleShuffle() {
    if (!shuffleOn) {
      if (queue.length < 2) return;
      baseQueue = queue.slice();
      var head = queue.slice(0, queuePos + 1);
      var rest = queue.slice(queuePos + 1);
      for (var i = rest.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1));
        var tmp = rest[i]; rest[i] = rest[j]; rest[j] = tmp;
      }
      queue = head.concat(rest);
      shuffleOn = true;
    } else {
      if (baseQueue) {
        var cur = queue[queuePos];
        queue = baseQueue.slice();
        queuePos = queue.indexOf(cur);
        if (queuePos < 0) queuePos = 0;
        baseQueue = null;
      }
      shuffleOn = false;
    }
    showToast(shuffleOn ? 'shuffle on' : 'shuffle off');
    renderFS();
    renderQueueSheet();
    // queue edit in stream mode: station tail/history follow
    if (stationControl()) {
      radioSendIntent('queue-sync', { silent: true });
    }
  }
  function cycleRepeat() {
    repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
    // name the state out loud: all vs one differ only by a tiny
    // badge on the button, which read as "repeat-one only" (oz,
    // Dec 11, 2026). same toast idiom as volume/mute/visualizer.
    showToast('repeat ' + repeatMode);
    renderFS();
  }

  // ---- keybind actions ------------------------------------------------
  // seek/volume/mute/queue/player toggles, shared by the keybind
  // dispatcher below (and the buttons that already call some of them).
  // seek mirrors the seek-bar handler: currentTime moves, lastTime
  // follows (so the listen delta doesn't count the jump), and the
  // position display updates at once.
  function seekBy(sec) {
    if (!currentId) return;
    var nt = (audio.currentTime || 0) + sec;
    if (nt < 0) nt = 0;
    if (audio.duration && nt > audio.duration) nt = audio.duration;
    audio.currentTime = nt;
    lastTime = nt;
    if (!fsScrubbing && fsSeek) fsSeek.value = nt;
    if (fsElapsed) fsElapsed.textContent = fmt(nt);
  }
  function volumeStep(d) {
    var v = Math.min(1, Math.max(0, (audio.volume || 0) + d));
    audio.volume = v;
    showToast('volume ' + Math.round(v * 100) + '%');
  }
  function toggleMute() {
    audio.muted = !audio.muted;
    showToast(audio.muted ? 'muted' : 'sound on');
  }
  function toggleQueue() {
    if (sheetOpen()) closeSheet();
    else openSheet();
  }
  function toggleFS() {
    if (fsEl && !fsEl.hidden) closeFS();
    else openFS();
  }
  // dispatch a keybind action id (from the stored map in
  // assets/keybinds.js). 'openFilter' joins when the filter branch
  // lands.
  function runKeybindAction(a) {
    if (a === 'toggle') toggle();
    else if (a === 'stop') stopTrack();
    else if (a === 'prev') playPrev();
    else if (a === 'next') playNext();
    else if (a === 'shuffle') toggleShuffle();
    else if (a === 'repeat') cycleRepeat();
    else if (a === 'seekBack') seekBy(-5);
    else if (a === 'seekFwd') seekBy(5);
    else if (a === 'volDown') volumeStep(-0.1);
    else if (a === 'volUp') volumeStep(0.1);
    else if (a === 'mute') toggleMute();
    else if (a === 'toggleQueue') toggleQueue();
    else if (a === 'toggleFS') toggleFS();
    else if (a === 'visualizer') toggleViz();
  }

  // ---- visualizer (343 embed) ----------------------------------------
  // the 343 infinity engine, embedded chrome-less at
  // 343.casuconsulto.click/embed/, fills the .fs-art panel when on —
  // one background at a time, it replaces the art inside the panel
  // (img + title hide under .viz-on, the panel stays as the frame,
  // so the lyrics and info stay readable on the plain dialog
  // background). the embed src is set when the shell initializes
  // (preload) so toggling is instant instead of eating the embed's
  // load on first toggle — the iframe stays hidden until viz is on,
  // and no audio frames are posted until then. la.playa owns
  // the AudioContext: when the visualizer is on it wraps
  // <audio id="player"> in a MediaElementSource + analyser (fftSize
  // 256, smoothing 0.82) and posts 128 frequency bins per frame at
  // ~30fps to the iframe. the audio is cors-clean (caddy sends
  // Access-Control-Allow-Origin for the player origins, and the
  // <audio> carries crossorigin="anonymous") — without both halves
  // the analyser outputs zeros. no audio degrades gracefully: the
  // embed keeps moving on its generative scenes and decays to
  // silence after 1.5s with no frames. the analyser is only created
  // when the visualizer is actually used, never on a plain play.
  var VIZ_ORIGIN = 'https://343.casuconsulto.click';
  var vizOn = false;
  // Reactivity modes (343 engine): a mode is a named mapping from the
  // audio bands onto the visuals. The engine advertises its mode list
  // in the 'ready' event; the list below is the fallback until that
  // arrives. Sensitivity is the engine's gain (0.05-2.5, default 0.6)
  // — how much the audio moves the scene. Both persist across sessions.
  var VIZ_MODES = [
    { id: 'pulse', label: 'Pulse' },
    { id: 'spectrum', label: 'Spectrum' },
    { id: 'beat', label: 'Beat' },
    { id: 'calm', label: 'Calm' },
    { id: 'off', label: 'Off' },
  ];
  var vizMode = 'pulse';
  var vizSens = 0.6;
  try {
    var storedMode = localStorage.getItem('player:reactivity');
    if (storedMode && VIZ_MODES.some(function (m) { return m.id === storedMode; })) vizMode = storedMode;
    var storedSens = parseFloat(localStorage.getItem('player:reactivity-sensitivity'));
    if (isFinite(storedSens)) vizSens = Math.max(0.05, Math.min(2.5, storedSens));
  } catch (e) {}
  // The embed takes mode + sensitivity as URL params on first load, so
  // they apply before any postMessage can arrive. Later changes go over
  // postMessage `set` instead — reloading the iframe would re-fetch
  // the whole 271-image library.
  function vizUrl() {
    // embed.html directly, not /embed/: the pretty path is a
    // vercel.json rewrite that a deploy-set omission dropped
    // (oz dec 17, embed 404 while embed.html stayed 200, and
    // vercel deploys are fair-use blocked so it can't be
    // restored from here). the file is the contract.
    return 'https://343.casuconsulto.click/embed.html?embed=1&autovj=1&mouse=off'
      + '&reactivity=' + encodeURIComponent(vizMode)
      + '&sensitivity=' + vizSens.toFixed(2);
  }
  var fsVizMode = document.getElementById('fs-viz-mode');
  var fsVizSens = document.getElementById('fs-viz-sens');
  var fsVizSensVal = document.getElementById('fs-viz-sens-val');
  function rebuildVizModeOptions() {
    if (!fsVizMode) return;
    var cur = fsVizMode.value || vizMode;
    fsVizMode.innerHTML = '';
    VIZ_MODES.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id; opt.textContent = m.label;
      fsVizMode.appendChild(opt);
    });
    fsVizMode.value = VIZ_MODES.some(function (m) { return m.id === cur; }) ? cur : vizMode;
  }
  function applyVizMode() {
    if (!fsVizMode) return;
    vizMode = fsVizMode.value || 'pulse';
    try { localStorage.setItem('player:reactivity', vizMode); } catch (e) {}
    if (vizLoaded) vizPost({ type: '343-viz', cmd: 'set', reactivity: vizMode });
  }
  function applyVizSens() {
    if (!fsVizSens) return;
    vizSens = Math.max(0.05, Math.min(2.5, parseFloat(fsVizSens.value) || 0.6));
    if (fsVizSensVal) fsVizSensVal.textContent = vizSens.toFixed(2).replace(/\.?0+$/, '') + '×';
    try { localStorage.setItem('player:reactivity-sensitivity', String(vizSens)); } catch (e) {}
    if (vizLoaded) vizPost({ type: '343-viz', cmd: 'set', sensitivity: vizSens });
  }
  if (fsVizMode) { rebuildVizModeOptions(); fsVizMode.value = vizMode; fsVizMode.addEventListener('change', applyVizMode); }
  if (fsVizSens) { fsVizSens.value = String(vizSens); applyVizSens(); fsVizSens.addEventListener('input', applyVizSens); }
  // Fullscreen visualizer: not full-bleed (the viz behind everything) —
  // the art panel itself goes fixed over the whole viewport, covering
  // every other control, while the audio keeps playing underneath. A
  // css overlay, not the Fullscreen API: ios safari only offers
  // fullscreen for <video>, so the api would do nothing on oz's phone.
  // Exit is the corner button, esc, or turning the viz off — the
  // toggle button itself is under the panel while fullscreen is on.
  var fsVizFsBtn = document.getElementById('fs-viz-fs-btn');
  var fsVizFsExit = document.getElementById('fs-viz-fs-exit');
  function setVizFullscreen(on) {
    if (!fsEl) return;
    var want = on === undefined ? !fsEl.classList.contains('viz-fs') : !!on;
    if (want && !vizOn) return; // fullscreen only makes sense with the viz on
    fsEl.classList.toggle('viz-fs', want);
    if (fsVizFsBtn) fsVizFsBtn.setAttribute('aria-pressed', String(want));
  }
  if (fsVizFsBtn) fsVizFsBtn.addEventListener('click', function () { setVizFullscreen(); });
  if (fsVizFsExit) fsVizFsExit.addEventListener('click', function () { setVizFullscreen(false); });
  var vizAudio = null; // {ctx, analyser, bins} once attempted; false = unsupported
  var vizShadow = null; // a mirror of <audio id="player"> that the
  // analyser listens to — the analyser must NOT wrap the main element:
  // createMediaElementSource re-routes the element's output through
  // the AudioContext, and ios suspends the context when the app
  // backgrounds, so playback stopped whenever oz closed the app.
  // the shadow is captured instead; the main element plays directly
  // and keeps playing in the background like it used to.
  // the shadow only mirrors timing — it never drives the ui, the
  // queue, or the listen counting, which all stay on the main element.
  var vizRaf = null;
  var vizLastPost = 0;
  var vizLoaded = false;
  function vizPost(msg) {
    if (!fsViz || !fsViz.contentWindow) return;
    try { fsViz.contentWindow.postMessage(msg, VIZ_ORIGIN); } catch (e) {}
  }
  function ensureVizAudio() {
    if (vizAudio !== null) return vizAudio || null;
    try {
      if (!window.AudioContext && !window.webkitAudioContext) { vizAudio = false; return null; }
      var AC = window.AudioContext || window.webkitAudioContext;
      var ctx = new AC();
      if (!vizShadow) {
        vizShadow = new Audio();
        vizShadow.crossOrigin = 'anonymous'; // same as the main element:
        // without CORS it only ever reads zeros.
        // the shadow is NEVER muted and its volume stays at 1: the
        // element's volume/muted are applied BEFORE the
        // MediaElementSource, so a muted shadow feeds the analyser
        // zeros — that is why nothing pulsed and no beat fx fired
        // after the shadow landed. it stays silent a different way:
        // its graph never reaches the speakers (see below).
        vizShadow.preload = 'auto';
      }
      var src = ctx.createMediaElementSource(vizShadow);
      var analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      // 0.5, not 0.82: the old smoothing smeared kick transients flat
      // before the engine ever saw them, so beats barely registered.
      // per-mode smoothing still lives engine-side.
      analyser.smoothingTimeConstant = 0.5;
      src.connect(analyser);
      // NOTE: no analyser.connect(ctx.destination). the analyser is a
      // tap — it gets its data without reaching the speakers. connecting
      // it would play the shadow through the speakers on top of the
      // main element, doubling the audio.
      vizAudio = { ctx: ctx, analyser: analyser, bins: new Uint8Array(analyser.frequencyBinCount) };
    } catch (e) { vizAudio = false; return null; }
    return vizAudio;
  }
  // what is actually making sound right now: the radio stream
  // element in stream mode (the direct deck sits paused — keying
  // the viz off it alone starved the embed, oz dec 17), else the
  // direct deck. radioPlaying/radioAudio are declared with the
  // radio section below; var hoisting makes them readable here
  // by the time any of this runs.
  function vizSource() {
    if (typeof radioPlaying !== 'undefined' && radioPlaying &&
        radioAudio && radioAudio.src) {
      return { src: radioAudio.src, live: true, el: radioAudio };
    }
    if (audio && !audio.paused && audio.src) {
      return { src: audio.src, live: false, el: audio };
    }
    return null;
  }
  function vizSyncShadow(source) {
    if (!vizShadow || !source) return;
    try {
      if (vizShadow.src !== source.src) {
        vizShadow.src = source.src;
        // live stream: never seek the shadow. its clock starts
        // at its own join, so it always "drifts" from the radio
        // element's — seeking on that would rebuffer every tick.
        if (!source.live) {
          vizShadow.currentTime = source.el.currentTime || 0;
        }
      } else if (!source.live &&
          Math.abs(vizShadow.currentTime - source.el.currentTime) > 0.3) {
        vizShadow.currentTime = source.el.currentTime;
      }
    } catch (e) { /* metadata not loaded yet — the next tick retries */ }
    if (vizShadow.paused) {
      var p = vizShadow.play();
      if (p && p.catch) p.catch(function () {});
    }
  }
  function vizTick(ts) {
    vizRaf = null;
    if (!vizOn || !fsEl || fsEl.hidden) return;
    var source = vizSource();
    if (!source) {
      if (vizShadow && !vizShadow.paused) vizShadow.pause();
      return;
    }
    if (ts - vizLastPost >= 33) {
      vizLastPost = ts;
      var va = ensureVizAudio();
      if (va) {
        vizSyncShadow(source);
        if (va.ctx.state === 'suspended') va.ctx.resume().catch(function () {});
        va.analyser.getByteFrequencyData(va.bins);
        vizPost({ type: '343-viz', cmd: 'audio', data: va.bins.slice() });
      }
    }
    vizRaf = requestAnimationFrame(vizTick);
  }
  function vizStartLoop() {
    if (vizRaf !== null || !vizOn) return;
    vizLastPost = 0;
    vizRaf = requestAnimationFrame(vizTick);
  }
  function vizStopLoop() {
    if (vizRaf !== null) { cancelAnimationFrame(vizRaf); vizRaf = null; }
  }
  function setViz(on) {
    // offline shell (stage 2): the 343 embed is cross-origin and
    // never cached, so offline with the embed never loaded, turning
    // viz on would unhide a blank iframe over the art. keep the art,
    // say why, change no state.
    if (on && !vizLoaded && navigator.onLine === false) {
      showToast('visualizer needs a connection');
      return;
    }
    vizOn = !!on;
    if (fsEl) fsEl.classList.toggle('viz-on', vizOn);
    if (fsVizBtn) fsVizBtn.setAttribute('aria-pressed', vizOn ? 'true' : 'false');
    if (!vizOn) {
      vizStopLoop();
      vizPost({ type: '343-viz', cmd: 'pause' });
      if (fsViz) fsViz.hidden = true;
      setVizFullscreen(false);
      showToast('visualizer off');
      return;
    }
    if (fsViz) {
      if (!fsViz.src) fsViz.src = vizUrl();
      fsViz.hidden = false;
    }
    if (vizLoaded) vizPost({ type: '343-viz', cmd: 'resume' });
    if (vizSource()) { ensureVizAudio(); vizStartLoop(); }
    showToast('visualizer on · ' + vizMode);
  }
  function toggleViz() { setViz(!vizOn); }
  if (fsViz) {
    fsViz.addEventListener('load', function () {
      vizLoaded = true;
      if (vizOn) vizPost({ type: '343-viz', cmd: 'resume' });
    });
  }
  // preload: set the embed src at shell init so the first toggle is
  // instant. the iframe stays hidden until viz is on, and the audio
  // feed still only runs while viz is on.
  if (fsViz && !fsViz.src) fsViz.src = vizUrl();
  if (fsVizBtn) fsVizBtn.addEventListener('click', function () { toggleViz(); });
  window.addEventListener('message', function (ev) {
    if (ev.origin !== VIZ_ORIGIN) return;
    var msg = ev.data || {};
    if (msg.type !== '343-viz') return;
    if (msg.event === 'ready') {
      vizLoaded = true;
      // The engine advertises its real mode list; rebuild the picker
      // from it so a future engine mode shows up with no player change.
      if (Array.isArray(msg.reactivity) && msg.reactivity.length) {
        VIZ_MODES = msg.reactivity.filter(function (m) { return m && typeof m.id === 'string'; });
        rebuildVizModeOptions();
        if (!VIZ_MODES.some(function (m) { return m.id === vizMode; })) {
          vizMode = VIZ_MODES[0].id;
          try { localStorage.setItem('player:reactivity', vizMode); } catch (e) {}
        }
        if (fsVizMode) fsVizMode.value = vizMode;
      }
      // Re-assert mode + sensitivity now the embed can hear them (the
      // URL params already applied them at boot; this covers a mode
      // picked before the iframe finished loading).
      vizPost({ type: '343-viz', cmd: 'set', reactivity: vizMode, sensitivity: vizSens });
    }
    // 'error' events carry the embed's failure message; nothing to
    // do here — the viz just stays dark and the art is one toggle away.
  });

  // ---- remote control (/remote/ page + MCP endpoint -> this session) --
  // postMessage can't reach across devices, so the server is the
  // middleman: a sender POSTs commands to /api/player/command
  // (/remote/ with the oz token; the player MCP endpoint with a
  // scoped command key that can send but never receive), this
  // session polls for them (GET, oz token only) and obeys in order.
  // oz-only: the poll runs only while this device holds an oz token
  // (localstorage player:ozToken); a visitor session never polls, so
  // it can never receive a command. the token rides in the query
  // string over https, same as ?session= on the now endpoint.
  // commands older than ~60s are stale and the server never
  // delivers them; a delivered batch is taken once (GET deletes
  // it), so a command can't land twice. unknown commands and
  // unknown track ids are ignored with a toast, never throw.
  var REMOTE_POLL_MS = 5000;
  var remoteTimer = null;
  function seekTo(pos) {
    if (!currentId) return;
    var nt = pos;
    if (nt < 0) nt = 0;
    if (audio.duration && nt > audio.duration) nt = audio.duration;
    audio.currentTime = nt;
    lastTime = nt;
    if (!fsScrubbing && fsSeek) fsSeek.value = nt;
    if (fsElapsed) fsElapsed.textContent = fmt(nt);
  }
  function setShuffle(on) {
    if (!!on !== shuffleOn) toggleShuffle();
  }
  function setRepeat(mode) {
    if (mode !== 'off' && mode !== 'all' && mode !== 'one') return;
    repeatMode = mode;
    renderFS();
  }
  // play-track / queue (MCP endpoint, dec 11, 2026): the registry
  // only holds the current page's rows until ensureFullRegistry
  // runs, so resolve the id against the full library first.
  // play-track uses playFromList — the tap-replace path: queue is
  // the track's view remainder when its row is on this page, just
  // the track itself when it isn't. queue appends (addToQueue) or
  // inserts after current (playNextItem) — the context menu's own
  // functions, including their nothing-playing behavior.
  function remoteTrack(cmd, args) {
    var id = args.track_id;
    if (typeof id !== 'string' || !id) return null;
    return ensureFullRegistry().then(function () {
      var t = tracks[id];
      if (t) return t;
      // html/data skew (see refreshFullRegistry): a just-downloaded
      // track can be missing from the sw-cached registry. one fresh
      // fetch + recheck before calling it unknown.
      return refreshFullRegistry().then(function () { return tracks[id]; });
    }).then(function (t) {
      if (!t) { showToast('remote: unknown track'); return; }
      var title = (typeof args.title === 'string' && args.title) || t.title || id;
      if (cmd === 'play-track') {
        playFromList(id);
        showToast('remote: ' + title);
      } else if (args.next) {
        playNextItem(id);
        showToast('remote: up next "' + title + '"');
      } else {
        addToQueue(id);
        showToast('remote: queued "' + title + '"');
      }
    }).catch(function () { /* registry fetch failed: ignore */ });
  }
  function runRemoteCommand(cmd, args) {
    args = args || {};
    try {
      if (cmd === 'play') {
        if (currentId) { audio.play().catch(function () {}); }
        else {
          var first = firstPlayableId();
          if (first) playFromList(first);
        }
      }
      else if (cmd === 'pause') audio.pause();
      else if (cmd === 'toggle') toggle();
      else if (cmd === 'stop') stopTrack();
      else if (cmd === 'next') playNext();
      else if (cmd === 'prev') playPrev();
      else if (cmd === 'seek') {
        if (typeof args.seconds === 'number') seekBy(args.seconds);
        else if (typeof args.position === 'number') seekTo(args.position);
      }
      else if (cmd === 'volume') {
        if (typeof args.level === 'number') audio.volume = Math.min(1, Math.max(0, args.level));
      }
      else if (cmd === 'mute') {
        if (typeof args.muted === 'boolean') audio.muted = args.muted;
        else toggleMute();
      }
      else if (cmd === 'shuffle') {
        if (typeof args.on === 'boolean') setShuffle(args.on);
        else toggleShuffle();
      }
      else if (cmd === 'repeat') {
        if (typeof args.mode === 'string') setRepeat(args.mode);
        else cycleRepeat();
      }
      else if (cmd === 'play-track' || cmd === 'queue') {
        return remoteTrack(cmd, args);
      }
      else if (cmd === 'play-playlist' || cmd === 'playlist') {
        // dec 16 2026 (tcpbot :music playlist start): load the
        // playlist as the queue and play. registry first, same as
        // play-track; unknown/empty playlist toasts, never throws.
        if (typeof args.playlist_id !== 'string' || !args.playlist_id) return null;
        return ensureFullRegistry().then(function () {
          return playPlaylist(args.playlist_id, args.shuffle === true);
        }).then(function (ok) {
          showToast(ok
            ? 'remote: playlist ' + ((typeof args.title === 'string' && args.title) || args.playlist_id)
            : 'remote: unknown or empty playlist');
        }).catch(function () { /* registry/api failed: ignore */ });
      }
      // unknown command: ignored, never throws.
    } catch (e) { /* a bad remote command must never break playback */ }
    return null;
  }
  function pollRemoteCommands() {
    var tok = ozToken();
    if (!tok) return;
    fetch('/api/player/command?oztoken=' + encodeURIComponent(tok)
      + '&sid=' + encodeURIComponent(sessionId)
      + '&class=' + encodeURIComponent(device.device_class)
      + '&label=' + encodeURIComponent(device.label))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok) return;
        // current shape { cmds: [...] }; tolerate the pre-queue
        // { cmd: {...} | null } shape during transition.
        var cmds = Array.isArray(d.cmds) ? d.cmds
          : (d.cmd && typeof d.cmd.cmd === 'string' ? [d.cmd] : []);
        // execute in order: play-track/queue resolve async (full
        // registry), so chain — a pause sent after a play-track
        // must land after it, not before it starts.
        var chain = Promise.resolve();
        cmds.forEach(function (c) {
          if (!c || typeof c.cmd !== 'string') return;
          chain = chain.then(function () {
            return runRemoteCommand(c.cmd, c.args || {});
          });
        });
        return chain;
      })
      .catch(function () { /* offline: next poll retries */ });
  }
  function startRemotePoll() {
    if (remoteTimer) return;
    pollRemoteCommands();
    remoteTimer = setInterval(pollRemoteCommands, REMOTE_POLL_MS);
  }

  // ---- radio: stream mode (default) vs direct mode -------------------
  // oz dec 16 2026 ~23:46-23:51 cst; spec docs/radio-stream.md.
  // stream mode: listen to what oz is playing, at oz's position,
  // following track changes — the /player/radio.mp3 splice stream,
  // played on its OWN audio element so it never touches the direct
  // player's queue/heartbeat/play-events (a radio listener is not a
  // session; /now stays oz's). direct mode: the existing player,
  // pick a song. mode persists (localStorage player:mode); first
  // visit defaults to stream. nothing autoplays — the bar is the
  // control surface, play is a tap. tapping a track (direct audio
  // 'play') stops the stream and flips to direct: one thing at a
  // time, and the flip says which mode you're in.
  var MODE_KEY = 'player:mode';
  var radioMode = 'stream';
  try {
    var storedMode = window.localStorage.getItem(MODE_KEY);
    if (storedMode === 'direct' || storedMode === 'stream') radioMode = storedMode;
  } catch (e) { /* stream default stands */ }
  function radioApiBase() {
    try {
      var v = window.localStorage.getItem('player:apiBase');
      if (v === 'same-origin' || v === '') return '/api/player';
      if (v) return v.replace(/\/$/, '');
    } catch (e) { /* default below */ }
    return 'https://api.casuconsulto.click/player';
  }
  var radioAudio = null;
  var radioPlaying = false;
  var radioPollTimer = null;
  var radioFastTimer = null;
  var radioEls = null;
  // station announcer contract (oz dec 17 2026 00:51 cst; spec
  // docs/radio-stream.md): in stream mode prev/next are queue
  // INTENTS to the station, never a realtime local skip. the
  // server crossfades+announces+switches, then advertises the
  // completed switch in radio.json; only that updates this
  // readout. pure parse/label/intent logic: assets/station.js.
  var stationState = null;   // last parsed radio.json (or /now)
  var stationSending = false;
  // stream-mode station control is oz's: with an oz token, queue
  // actions (next/prev/jump/play-track/queue-add/queue-next/
  // playlist/edits) go to the station as intents carrying the
  // full local queue; without one, taps keep the existing direct
  // behavior (a visitor is never locked out of playing a track).
  function stationControl() {
    return radioMode === 'stream' && !!ozToken();
  }
  function isCurrentTrack(id) {
    if (!id) return false;
    if (radioMode === 'stream' && stationState && stationState.current) {
      return stationState.current.track_id === id;
    }
    if (currentId) return currentId === id;
    return queuePos >= 0 && queue[queuePos] === id;
  }
  function resumeCurrent() {
    // unpause/resume the current track, no queue mutation
    // (oz dec 17 double-click-current).
    if (radioMode === 'stream') {
      if (!radioPlaying) radioToggle();
      return;
    }
    if (currentId) {
      if (audio.paused) playDeck();
    } else if (queuePos >= 0 && queue[queuePos]) {
      loadTrack(queue[queuePos], true);
    }
  }
  function radioSetMode(mode, announce) {
    radioMode = mode;
    try { window.localStorage.setItem(MODE_KEY, mode); } catch (e) {}
    if (mode === 'direct') radioStop();
    radioRender();
    if (announce) showToast(mode === 'stream'
      ? 'stream mode — following oz live'
      : 'direct mode — pick a song');
    // entering stream mode: the station adopts the local queue
    // (queue-sync) so its tail/history match before mirror polls
    // start reconciling display state. silent: entering stream
    // is not a control action to toast about.
    if (mode === 'stream' && stationControl() &&
        queue.length && queuePos >= 0) {
      radioSendIntent('queue-sync',
        { silent: true, silentFailure: true });
    }
  }
  function radioStop() {
    radioPlaying = false;
    if (radioAudio) {
      radioAudio.pause();
      radioAudio.removeAttribute('src');
      radioAudio.load();
    }
    // stream was feeding the visualizer; direct deck is paused
    // too, so nothing is making sound — pause the embed. a
    // direct play restarts it via the deck 'play' event.
    if (vizOn && (!audio || audio.paused)) {
      vizStopLoop();
      vizPost({ type: '343-viz', cmd: 'pause' });
    }
    radioRender();
  }
  function radioToggle() {
    if (radioPlaying) { radioStop(); return; }
    // one thing at a time: stream play pauses the direct player.
    if (audio && !audio.paused) audio.pause();
    if (!radioAudio) {
      radioAudio = new Audio();
      radioAudio.preload = 'none';
    }
    // cache-bust: rejoining radio means joining at oz's position
    // now, never resuming a buffered old position.
    radioAudio.src = radioApiBase() + '/radio.mp3?t=' + Date.now();
    radioPlaying = true;
    radioAudio.play().catch(function () {
      radioPlaying = false;
      if (vizOn) {
        vizStopLoop();
        vizPost({ type: '343-viz', cmd: 'pause' });
      }
      radioRender();
      showToast('radio stream failed to start');
    });
    // the stream is the sound now — feed the visualizer from it
    // (vizSource prefers radioAudio while radioPlaying).
    if (vizOn) {
      var va = ensureVizAudio();
      if (va && va.ctx.state === 'suspended') va.ctx.resume().catch(function () {});
      if (vizLoaded) vizPost({ type: '343-viz', cmd: 'resume' });
      vizStartLoop();
    }
    radioRender();
    radioPollNow();
    if (stationState && (stationState.phase === 'paused' ||
        stationState.phase === 'off-air')) {
      showToast('station is ' + stationState.phase +
        ' — the stream is silence until oz plays; tap a track to listen direct');
    }
  }
  function radioApplyStation(state) {
    if (!radioEls || !state) return;
    var prev = stationState;
    stationState = state;
    // local queue mirror (oz dec 17): stream mode maintains
    // direct-mode local state — queuePos on station now-playing
    // (added to the queue if absent), station queue as tail,
    // history preserved. currentId/audio untouched: the stream
    // element is the sound, this is state/display only.
    // mirror only while actually listening to / controlling the
    // station: a visitor who landed on a /listen/ share page in
    // default stream mode has not joined the stream, and the
    // mirror moving queuePos onto the station's track under the
    // overlay made first play act on the wrong queue state
    // (malcom, dec 19 2026: broken until back, then play).
    if (radioMode === 'stream' && (radioPlaying || stationControl()) &&
        window.Station && Station.mirrorQueue) {
      var mirror = Station.mirrorQueue(queue, queuePos, state);
      if (mirror.changed) {
        (mirror.added || []).forEach(function (t) {
          if (t && t.track_id && !tracks[t.track_id]) {
            tracks[t.track_id] = {
              id: t.track_id, title: t.title || t.track_id,
              artist: t.artist || '',
              durationMs: (t.duration || 0) * 1000,
              href: '/listen/' + t.track_id + '/',
              audioUrl: '', source: 'station',
            };
          }
        });
        queue = mirror.queue;
        queuePos = mirror.queuePos;
        baseQueue = null; // station order is the order now
        renderQueueSheet();
        updateNbQpos();
      }
    }
    radioEls.now.textContent = window.Station
      ? Station.label(state)
      : 'live — ' + ((state.current && state.current.title) || '…');
    radioEls.bar.dataset.phase = state.phase || '';
    var switching = !!(window.Station && Station.isSwitching(state));
    if (radioEls.prevBtn) radioEls.prevBtn.disabled = switching || stationSending;
    if (radioEls.nextBtn) radioEls.nextBtn.disabled = switching || stationSending;
    if (prev && window.Station && Station.switchComplete(prev, state) &&
        state.current) {
      // the advertised switch landed: display flips now, not on ack
      showToast('station switched — ' + state.current.title);
    }
    // poll faster while a switch is in flight so the phase readout
    // and the switch-complete flip land promptly
    if (switching && radioMode === 'stream') {
      if (radioFastTimer) clearTimeout(radioFastTimer);
      radioFastTimer = setTimeout(radioPollNow, 1500);
    }
  }
  function radioPollNow() {
    if (radioMode !== 'stream' || !radioEls) return;
    fetch(radioApiBase() + '/radio.json')
      .then(function (r) {
        if (!r.ok) throw { status: r.status };
        return r.json();
      })
      .then(function (d) {
        if (window.Station) radioApplyStation(Station.parseState(d));
      })
      .catch(function (e) {
        // radio.json not landed yet (404/501): degrade the readout
        // to /now, phase unknown. display only — skip stays
        // intent-only, never a local fallback.
        if (e && (e.status === 404 || e.status === 501)) {
          fetch('/api/player/now').then(function (r) { return r.json(); })
            .then(function (d) {
              if (window.Station) radioApplyStation(Station.parseState(d));
            }).catch(function () { /* readout retries next poll */ });
        }
        /* other failures: readout retries next poll */
      });
  }
  // send a queue intent; the ack means queued, not switched. the
  // readout keeps showing the current track until radio.json
  // advertises announcing/crossfading and then the completed
  // switch. failure surfaces honestly — nothing skips locally.
  function radioSendIntent(action, opts) {
    opts = opts || {};
    if (radioMode !== 'stream') return false;
    var isSwitch = action === 'next' || action === 'prev' ||
      action === 'play-track' || action === 'playlist';
    if (isSwitch && stationSending) return false;
    if (!window.Station) {
      showToast('station controls unavailable — nothing skipped locally');
      return false;
    }
    if (isSwitch) {
      stationSending = true;
      radioApplyStation(stationState);
    }
    // explicit target from the local queue when known (wins
    // server-side); bare action lets the station resolve
    // next from heartbeat next_track_id / prev from history.
    // every intent carries the full local queue as flat
    // queue_tracks + queue_index (target index for switch
    // intents, current index for add/next/sync) so the station
    // adopts it — jumps/edits/clear/add all match local state.
    var intentOpts = { origin: 'web', token: ozToken() || '' };
    var targetIdx = typeof opts.targetIdx === 'number'
      ? opts.targetIdx
      : action === 'next' ? queuePos + 1
      : action === 'prev' ? queuePos - 1
      : queuePos;
    var targetId = opts.targetId ||
      (targetIdx >= 0 && targetIdx < queue.length
        ? queue[targetIdx] : null);
    if ((action === 'next' || action === 'prev') &&
        targetId && tracks[targetId]) {
      intentOpts.next_track_id = targetId;
      intentOpts.next_title = tracks[targetId].title;
      intentOpts.next_artist = tracks[targetId].artist;
    }
    if (action === 'play-track' && targetId) {
      intentOpts.track_id = targetId;
      if (tracks[targetId]) {
        intentOpts.title = tracks[targetId].title;
        intentOpts.artist = tracks[targetId].artist;
        intentOpts.duration_s =
          Math.round((tracks[targetId].durationMs || 0) / 1000);
      }
    }
    if (opts.tracks) {
      intentOpts.tracks = Station.queueTracks(opts.tracks, tracks);
    }
    var queueIds = opts.queueIds || queue;
    if (queueIds.length || opts.explicitQueue ||
        action === 'queue-sync') {
      intentOpts.queue_tracks = Station.queueTracks(queueIds, tracks);
      intentOpts.queue_index = targetIdx;
    }
    if (stationState && stationState.current) {
      intentOpts.current_track_id = stationState.current.track_id;
    }
    var toasts = {
      'next': 'skip queued — station will announce + crossfade',
      'prev': 'skip queued — station will announce + crossfade',
      'play-track': 'queued — station will announce + crossfade',
      'playlist': 'queued — station will announce + crossfade',
      'queue-add': 'added to station queue',
      'queue-next': 'up next on station',
    };
    fetch(radioApiBase() + '/radio/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Station.intentBody(action, intentOpts)),
    }).then(function (r) {
      if (isSwitch) stationSending = false;
      if (!r.ok) {
        return r.json().catch(function () { return {}; })
          .then(function (d) {
            throw { status: r.status, error: d && d.error };
          });
      }
      if (!opts.silent && toasts[action]) showToast(toasts[action]);
      radioApplyStation(stationState);
      radioPollNow();
    }).catch(function (e) {
      if (isSwitch) stationSending = false;
      if (!opts.silentFailure) {
        showToast(Station.intentErrorMessage(e && e.status) +
          (e && e.error ? ' (' + e.error + ')' : ''));
      }
      radioApplyStation(stationState);
    });
    return true;
  }
  function radioRender() {
    if (!radioEls) return;
    var stream = radioMode === 'stream';
    radioEls.bar.dataset.mode = radioMode;
    radioEls.streamBtn.setAttribute('aria-pressed', stream ? 'true' : 'false');
    radioEls.directBtn.setAttribute('aria-pressed', stream ? 'false' : 'true');
    radioEls.playBtn.hidden = !stream;
    if (radioEls.prevBtn) radioEls.prevBtn.hidden = !stream;
    if (radioEls.nextBtn) radioEls.nextBtn.hidden = !stream;
    radioEls.now.hidden = !stream;
    radioEls.plsBtn.hidden = !stream;
    radioEls.playBtn.textContent = radioPlaying ? 'pause stream' : 'play stream';
    if (stream) radioPollNow();
  }
  function initRadioBar() {
    var topbar = document.querySelector('.topbar');
    if (!topbar || document.getElementById('radio-bar')) return;
    var bar = document.createElement('div');
    bar.id = 'radio-bar';
    bar.innerHTML = '<span class="radio-label">la.playa radio</span>'
      + '<span class="radio-modes" role="group" aria-label="listening mode">'
      + '<button id="radio-mode-stream" type="button">stream</button>'
      + '<button id="radio-mode-direct" type="button">direct</button></span>'
      + '<button id="radio-prev" type="button" title="previous — ask the station (announce + crossfade, never instant)">⏮</button>'
      + '<button id="radio-play" type="button">play stream</button>'
      + '<button id="radio-next" type="button" title="next — ask the station (announce + crossfade, never instant)">⏭</button>'
      + '<span id="radio-now" class="radio-now">…</span>'
      + '<button id="radio-pls" type="button">copy pls link</button>';
    topbar.parentNode.insertBefore(bar, topbar.nextSibling);
    radioEls = {
      bar: bar,
      streamBtn: bar.querySelector('#radio-mode-stream'),
      directBtn: bar.querySelector('#radio-mode-direct'),
      playBtn: bar.querySelector('#radio-play'),
      prevBtn: bar.querySelector('#radio-prev'),
      nextBtn: bar.querySelector('#radio-next'),
      now: bar.querySelector('#radio-now'),
      plsBtn: bar.querySelector('#radio-pls'),
    };
    radioEls.streamBtn.addEventListener('click', function () { radioSetMode('stream', true); });
    radioEls.directBtn.addEventListener('click', function () { radioSetMode('direct', true); });
    radioEls.playBtn.addEventListener('click', radioToggle);
    radioEls.prevBtn.addEventListener('click', function () { radioSendIntent('prev'); });
    radioEls.nextBtn.addEventListener('click', function () { radioSendIntent('next'); });
    radioEls.plsBtn.addEventListener('click', function () {
      var url = radioApiBase() + '/radio.pls';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(
          function () { showToast('pls link copied'); },
          function () { showToast('copy failed'); });
      } else showToast(url);
    });
    // direct playback wins: a track tap stops the stream and the
    // mode follows the sound.
    if (audio) audio.addEventListener('play', function () {
      if (radioPlaying || radioMode === 'stream') radioSetMode('direct', false);
    });
    radioRender();
    if (radioPollTimer) clearInterval(radioPollTimer);
    radioPollTimer = setInterval(radioPollNow, 5000);
  }

  // ---- queue: the slide-up sheet ----------------------------------------
  // the sheet shows the FULL queue from the start: played tracks stay
  // visible before the current one, clickable to jump back to them; the
  // current track is marked. nothing is dropped when advancing. the
  // sheet is hidden unless engaged — it never renders on screen
  // uninvited. there is no inline queue list anywhere else.
  function renderQueueSheet() {
    if (!qsList) return;
    // keep the scroll spot when the list rebuilds mid-view (auto-advance).
    var top = qsList.scrollTop || 0;
    qsList.innerHTML = '';
    // stream mirror: queuePos tracks station now-playing even
    // though currentId (direct deck) never moved
    var t = (currentId && tracks[currentId]) ||
      (queuePos >= 0 && tracks[queue[queuePos]]);
    if (qsNow) {
      qsNow.textContent = t
        ? 'now playing: ' + t.title + ' — ' + t.artist
        : 'nothing playing — tap a track to start.';
    }
    if (queuePos < 0) {
      qsList.scrollTop = top;
      return;
    }
    for (var i = 0; i < queue.length; i++) {
      (function (idx) {
        var qt = tracks[queue[idx]];
        if (!qt) return;
        var li = document.createElement('li');
        if (idx === queuePos) li.classList.add('playing');
        else if (idx < queuePos) li.classList.add('played');
        if (queueSelected[idx + ':' + queue[idx]]) {
          li.classList.add('selected');
          li.setAttribute('aria-selected', 'true');
        }
        var a = document.createElement('a');
        a.className = 't';
        a.href = qt.href;
        a.setAttribute('data-id', qt.id);
        a.setAttribute('data-qidx', String(idx));
        var title = document.createElement('span');
        title.className = 't-title';
        title.textContent = qt.title;
        var art = document.createElement('span');
        art.className = 'q-artist';
        art.textContent = qt.artist;
        var durSpan = document.createElement('span');
        durSpan.className = 'dur';
        durSpan.textContent = '[' + fmt(qt.durationMs / 1000) + ']';
        a.appendChild(title);
        a.appendChild(art);
        a.appendChild(durSpan);
        li.appendChild(a);
        qsList.appendChild(li);
      })(i);
    }
    qsList.scrollTop = top;
    updateNbQpos();
    var delBtn = document.getElementById('qs-delete-selected');
    if (delBtn) {
      var selN = Object.keys(queueSelected).length;
      delBtn.textContent = selN <= 1 ? 'remove selected'
        : 'remove ' + selN + ' selected';
    }
  }

  // ---- queue sheet (bottom sheet, hidden unless engaged) -----------------
  // an overlay like the full-screen player, NOT a page: navigating away
  // would stop playback and lose the in-memory queue. closing it just
  // hides it — it returns you to wherever you were (the player, or the
  // list), never anywhere else.
  function openSheet() {
    if (!qsEl) return;
    injectQueueSortBar();
    renderQueueSheet();
    qsEl.hidden = false;
    // layout-only hook: at desktop widths the queue is a side panel,
    // and html.qs-open narrows the player + now-playing bar beside it.
    // below the desktop breakpoint no rule reads this class, so the
    // mobile layout is untouched.
    document.documentElement.classList.add('qs-open');
    if (qsBackdrop) qsBackdrop.hidden = false;
    // rAF so the translateY transition runs from the hidden position.
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { qsEl.classList.add('open'); });
    });
  }
  function closeSheet() {
    if (!qsEl) return;
    qsEl.classList.remove('open');
    document.documentElement.classList.remove('qs-open');
    qsEl.hidden = true;
    if (qsBackdrop) qsBackdrop.hidden = true;
  }
  function sheetOpen() {
    return !!(qsEl && !qsEl.hidden);
  }

  // ---- sort options (oz dec 17) -------------------------------------
  // library + playlist views: sort each track list in place
  // (title/artist/album/duration/date, asc/desc toggle, persisted
  // player:sort; 'none' restores the rendered order). queue:
  // reorder the queue itself, current track identity preserved
  // via index remap, persisted player:queueSort; stream mode
  // syncs queue_tracks+queue_index to the station.
  function saveSortPref(key, pref) {
    try { window.localStorage.setItem(key, JSON.stringify(pref)); }
    catch (e) { /* private mode: sort just doesn't persist */ }
  }
  function sortListRows(ul) {
    if (!ul || !window.TrackSort) return;
    var rows = ulRows(ul);
    rows.forEach(function (li, i) {
      if (li.dataset.sortOrig === undefined) {
        li.dataset.sortOrig = String(i);
      }
    });
    var entries = rows.map(function (li) {
      var a = li.querySelector('a.t');
      return { li: li, id: a && a.getAttribute('data-id'),
        orig: parseInt(li.dataset.sortOrig, 10) || 0 };
    }).filter(function (e) { return e.id; });
    var byId = {};
    entries.forEach(function (e) { byId[e.id] = tracks[e.id]; });
    var sortedIds = TrackSort.sortIds(
      entries.map(function (e) { return e.id; }),
      byId, sortPref.field, sortPref.dir);
    // default = original rendered order, not current order
    if (sortPref.field === 'none') {
      entries.sort(function (a, b) { return a.orig - b.orig; });
      sortedIds = entries.map(function (e) { return e.id; });
    }
    var pool = {};
    entries.forEach(function (e) {
      (pool[e.id] = pool[e.id] || []).push(e.li);
    });
    sortedIds.forEach(function (id) {
      var li = pool[id] && pool[id].shift();
      if (li) ul.appendChild(li);
    });
    // re-page in place, keeping the current page; a sort during
    // search goes back to the page containing the first match.
    applyPaging(ul, { resetPage: !!currentQuery() });
  }
  function applySortToLists() {
    if (!window.TrackSort) return;
    document.querySelectorAll('#spa-content ul.tracks')
      .forEach(sortListRows);
    // artist rows (soundcloud/youtube sections): name sort only
    if (sortPref.field === 'artist' || sortPref.field === 'title' ||
        sortPref.field === 'none') {
      document.querySelectorAll('#spa-content ul.artist-rows')
        .forEach(function (ul) {
          var rows = ulRows(ul);
          rows.forEach(function (li, i) {
            if (li.dataset.sortOrig === undefined) {
              li.dataset.sortOrig = String(i);
            }
          });
          var sign = sortPref.dir === 'desc' &&
            sortPref.field !== 'none' ? -1 : 1;
          rows.sort(function (a, b) {
            if (sortPref.field === 'none') {
              return (parseInt(a.dataset.sortOrig, 10) || 0) -
                (parseInt(b.dataset.sortOrig, 10) || 0);
            }
            var na = (a.getAttribute('data-artist') || '').toLowerCase();
            var nb = (b.getAttribute('data-artist') || '').toLowerCase();
            return (na < nb ? -1 : na > nb ? 1 : 0) * sign;
          });
          rows.forEach(function (li) { ul.appendChild(li); });
          applyPaging(ul, { resetPage: !!currentQuery() });
        });
    }
    reorderRegistry();
  }
  function makeSortBar(kind, pref, onChange, options) {
    var bar = document.createElement('div');
    bar.className = 'sort-bar';
    bar.setAttribute('data-kind', kind);
    var label = document.createElement('label');
    label.textContent = 'sort ';
    var sel = document.createElement('select');
    sel.setAttribute('aria-label', kind + ' sort field');
    (options || [['none', 'none'], ['title', 'title'],
     ['artist', 'artist'], ['album', 'album'],
     ['duration', 'duration'], ['added', 'added'],
     ['playcount', 'playcount']]).forEach(function (o) {
      var opt = document.createElement('option');
      opt.value = o[0];
      opt.textContent = o[1];
      sel.appendChild(opt);
    });
    sel.value = pref.field;
    var dirBtn = document.createElement('button');
    dirBtn.type = 'button';
    dirBtn.setAttribute('aria-label', kind + ' sort direction');
    function paintDir() {
      dirBtn.textContent = pref.dir === 'desc' ? 'desc ↓' : 'asc ↑';
    }
    paintDir();
    sel.addEventListener('change', function () {
      pref.field = sel.value;
      onChange();
    });
    dirBtn.addEventListener('click', function () {
      pref.dir = pref.dir === 'desc' ? 'asc' : 'desc';
      paintDir();
      onChange();
    });
    label.appendChild(sel);
    bar.appendChild(label);
    bar.appendChild(dirBtn);
    return bar;
  }
  // reorder rendered playlist rows in place from their data-*
  // sort keys; renderPlaylists also sorts before first paint.
  function applyPlaylistSort() {
    if (!plList || !window.TrackSort) return;
    var rows = Array.prototype.slice.call(plList.children);
    var data = rows.map(function (li) {
      return {
        li: li,
        name: li.getAttribute('data-pl-name') || '',
        track_count: Number(li.getAttribute('data-pl-count')),
        created_at: li.getAttribute('data-pl-created') || null,
        orig: Number(li.getAttribute('data-pl-orig')) || 0,
      };
    });
    // input order = original api order, so 'none' restores it and
    // ties break the same way render-time sorting did.
    data.sort(function (a, b) { return a.orig - b.orig; });
    TrackSort.sortPlaylists(data,
      playlistSortPref.field, playlistSortPref.dir)
      .forEach(function (d) { plList.appendChild(d.li); });
    applyPaging(plList, { resetPage: true });
  }
  function injectLibrarySortBar() {
    if (!window.TrackSort) return;
    var spa = document.getElementById('spa-content');
    if (!spa) return;
    var main = spa.querySelector('main') || spa;
    // playlists page: sort the playlists themselves (name / track
    // count / created), never the track fields (oz 2026-12-22).
    if (spa.querySelector('#playlists')) {
      if (spa.querySelector('.sort-bar[data-kind="playlists"]')) return;
      var pbar = makeSortBar('playlists', playlistSortPref, function () {
        saveSortPref('player:playlistSort', playlistSortPref);
        applyPlaylistSort();
      }, [['none', 'none'], ['name', 'name'],
          ['count', 'track count'], ['created', 'created']]);
      main.insertBefore(pbar, main.firstChild);
      return;
    }
    if (spa.querySelector('.sort-bar[data-kind="library"]')) {
      return;
    }
    var anchorEl = spa.querySelector(
      'ul.tracks, ul.artist-rows');
    if (!anchorEl) return;
    var bar = makeSortBar('library', sortPref, function () {
      saveSortPref('player:sort', sortPref);
      applyLibrarySort();
    });
    main.insertBefore(bar, main.firstChild);
    if (sortPref.field !== 'none') applyLibrarySort();
  }
  // playcount sort data: personal play counts for every track
  // from the stats api (?counts=1). tracks absent from the map
  // keep playCount undefined = missing (sorts last, stable).
  var playCountsPromise = null;
  var playCountsLoaded = false;
  function ensurePlayCounts() {
    if (playCountsPromise) return playCountsPromise;
    playCountsPromise = fetch(
      radioApiBase() + '/stats?year=all&counts=1')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var counts = (d && d.play_counts) || {};
        Object.keys(counts).forEach(function (id) {
          if (tracks[id]) tracks[id].playCount = counts[id];
        });
        playCountsLoaded = true;
      })
      .catch(function () { playCountsLoaded = true; });
    return playCountsPromise;
  }
  function applyLibrarySort() {
    if (sortPref.field === 'playcount') {
      ensurePlayCounts().then(applySortToLists);
    } else {
      applySortToLists();
    }
  }
  function sortQueueNow() {
    if (!window.TrackSort || queue.length < 2) return;
    if (queueSortPref.field === 'none') return;
    if (queueSortPref.field === 'playcount' && !playCountsLoaded) {
      ensurePlayCounts().then(sortQueueNow);
      return;
    }
    var out = TrackSort.sortQueue(queue, queuePos, tracks,
      queueSortPref.field, queueSortPref.dir);
    queue = out.queue;
    queuePos = out.queuePos;
    baseQueue = null;
    shuffleOn = false;
    queueSelected = {};
    queueSelectAnchor = -1;
    renderQueueSheet();
    updateNbQpos();
    renderFS();
    if (stationControl()) {
      radioSendIntent('queue-sync',
        { silent: true, explicitQueue: true });
    }
  }
  function injectQueueSortBar() {
    var host = document.getElementById('qs-sort');
    if (!host || host.querySelector('.sort-bar')) return;
    host.appendChild(makeSortBar('queue', queueSortPref, function () {
      saveSortPref('player:queueSort', queueSortPref);
      sortQueueNow();
    }));
    var del = document.createElement('button');
    del.type = 'button';
    del.id = 'qs-delete-selected';
    del.textContent = 'delete selected';
    del.addEventListener('click', deleteSelectedQueueTracks);
    host.appendChild(del);
  }
  // queue multi-select delete (oz dec 17, deck parity bbfba17):
  // shift range / ctrl toggle selection; Delete key, context
  // menu "remove N selected", and the remove button all land
  // here. the currently PLAYING track is protected (kept, toast
  // says so); a paused current track is removable and the index
  // lands on the slid-in track without autoplaying. stream mode
  // syncs the explicit queue_tracks+queue_index after removal.
  function queueCurrentPlaying() {
    if (queuePos < 0) return false;
    if (radioMode === 'stream') {
      return radioPlaying || !!(stationState &&
        (stationState.phase === 'playing' ||
         stationState.phase === 'announcing' ||
         stationState.phase === 'crossfading'));
    }
    return !!currentId && currentId === queue[queuePos] &&
      !audio.paused;
  }
  function deleteSelectedQueueTracks() {
    var doomed = {};
    var keptCurrentPlaying = false;
    var playing = queueCurrentPlaying();
    Object.keys(queueSelected).forEach(function (key) {
      var idx = parseInt(key, 10);
      if (!queue[idx] || key !== idx + ':' + queue[idx]) return;
      if (playing && idx === queuePos) {
        keptCurrentPlaying = true;
        return;
      }
      doomed[idx] = true;
    });
    var n = Object.keys(doomed).length;
    if (!n) {
      if (keptCurrentPlaying) {
        showToast('kept current playing track -- ' +
          'pause it to remove it');
      }
      return;
    }
    var kept = [];
    var newPos = -1;
    var before = 0;
    queue.forEach(function (id, idx) {
      if (idx < queuePos && !doomed[idx]) before += 1;
      if (doomed[idx]) return;
      if (idx === queuePos) newPos = kept.length;
      kept.push(id);
    });
    var currentRemoved = queuePos >= 0 && !!doomed[queuePos];
    if (currentRemoved) {
      // paused current removed: index lands on the slid-in
      // track (or the new last), no autoplay
      newPos = kept.length ? Math.min(before, kept.length - 1) : -1;
    }
    queue = kept;
    queuePos = newPos;
    baseQueue = null;
    queueSelected = {};
    queueSelectAnchor = -1;
    if (currentRemoved && radioMode !== 'stream') {
      if (queuePos >= 0 && queue[queuePos]) {
        loadTrack(queue[queuePos], false);
      } else {
        audio.pause();
        currentId = null;
        renderFS();
      }
    }
    renderQueueSheet();
    updateNbQpos();
    renderFS();
    if (stationControl()) {
      radioSendIntent('queue-sync',
        { silent: true, explicitQueue: true });
    }
    showToast((n === 1 ? 'removed 1 track from queue'
      : 'removed ' + n + ' tracks from queue') +
      (keptCurrentPlaying ? ' (kept current playing track)' : ''));
  }
  function openQueueCtx(x, y) {
    if (!ctxEl) return;
    closeCtx();
    var n = Object.keys(queueSelected).length;
    ctxEl.innerHTML = '';
    var h = document.createElement('h3');
    h.textContent = 'queue';
    ctxEl.appendChild(h);
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = n <= 1 ? 'remove selected'
      : 'remove ' + n + ' selected';
    b.addEventListener('click', function () {
      closeCtx();
      deleteSelectedQueueTracks();
    });
    ctxEl.appendChild(b);
    ctxEl.hidden = false;
    ctxEl.style.left =
      Math.max(8, Math.min(x || 8, window.innerWidth - 268)) + 'px';
    ctxEl.style.top =
      Math.max(8, Math.min(y || 8, window.innerHeight - 120)) + 'px';
  }

  // ---- full-screen player ---------------------------------------------
  function renderFS() {
    if (!fsEl) return;
    var t = currentId && tracks[currentId];
    if (fsTitle) fsTitle.textContent = t ? t.title : 'nothing playing';
    if (fsArtist) fsArtist.textContent = t ? t.artist + (t.album ? ' · ' + t.album : '') + ' · ' + fmt(t.durationMs / 1000) : '';
    if (fsArtImg) {
      // real cover art when the track has it (an /add download or a
      // suno seed track); the typographic panel otherwise. a cover
      // that fails to load (404, dead host) falls back to the
      // typographic panel instead of an empty frame.
      var fsTitleText = t ? t.title : 'la.playa';
      fsArtImg.onerror = function () {
        fsArtImg.hidden = true;
        fsArtImg.removeAttribute('src');
        if (fsArtTitle) { fsArtTitle.hidden = false; fsArtTitle.textContent = fsTitleText; }
      };
      if (t && t.cover) {
        fsArtImg.src = t.cover;
        fsArtImg.hidden = false;
        if (fsArtTitle) fsArtTitle.hidden = true;
      } else {
        fsArtImg.hidden = true;
        fsArtImg.removeAttribute('src');
        if (fsArtTitle) {
          fsArtTitle.hidden = false;
          fsArtTitle.textContent = t ? t.title : 'la.playa';
        }
      }
    } else if (fsArtTitle) {
      fsArtTitle.textContent = t ? t.title : 'la.playa';
    }
    if (fsTotal) fsTotal.textContent = t ? fmt(t.durationMs / 1000) : '0:00';
    if (fsElapsed) fsElapsed.textContent = fmt(audio.currentTime || 0);
    if (fsSeek) {
      fsSeek.max = t ? Math.floor(t.durationMs / 1000) : 0;
      if (!fsScrubbing) fsSeek.value = audio.currentTime || 0;
    }
    updatePlayIcons();
    if (fsShuffle) {
      fsShuffle.setAttribute('aria-label', shuffleOn ? 'shuffle on' : 'shuffle off');
      fsShuffle.classList.toggle('on', shuffleOn);
    }
    if (fsRepeat) {
      fsRepeat.setAttribute('aria-label', 'repeat ' + repeatMode);
      fsRepeat.classList.toggle('on', repeatMode !== 'off');
      var repOne = fsRepeat.querySelector('.rep-one');
      if (repOne) repOne.hidden = repeatMode !== 'one';
    }
    if (fsDownload) {
      var saved = t && !t.local && window.PlayerOffline &&
        window.PlayerOffline.isDownloaded(t.id);
      fsDownload.hidden = !t || !!t.local;
      fsDownload.textContent = saved
        ? 'saved for offline — remove' : 'download for offline';
    }
    // share surfaces need a public link: local files have none.
    if (fsShare) fsShare.hidden = !t || !!t.local;
    if (fsCopy) fsCopy.hidden = !t || !!t.local;
    if (fsRemix) {
      // remix (dec 11, 2026): oz-token browsers only, current
      // track, never local files. visitors keep fs-share.
      fsRemix.hidden = !t || !!t.local || !ozToken();
    }
    renderFSLyrics();
    renderQueueSheet();
  }

  // ---- lyrics (full-screen player) --------------------------------------
  // data.json carries the lyrics — multi-KB text, so the DOM registry
  // (data-* attributes) is the wrong place for it. fetched once, lazily,
  // and cached; the panel shows only when the current track has lyrics,
  // and stays hidden while the fetch is in flight or the track has none.
  // the fetch itself is shared with the full registry (below): one
  // /data.json fetch per session for the whole shell, not one per
  // consumer. each consumer handles its own failure.
  var dataJsonPromise = null;
  function fetchDataJson() {
    if (!dataJsonPromise) {
      dataJsonPromise = fetch('/data.json').then(function (r) { return r.json(); });
    }
    return dataJsonPromise;
  }
  var lyricsById = null; // id -> lyrics string, once /data.json loads
  var lyricsFetching = false;
  function fetchLyrics() {
    if (lyricsById || lyricsFetching) return;
    lyricsFetching = true;
    fetchDataJson().then(function (list) {
      lyricsById = {};
      (Array.isArray(list) ? list : []).forEach(function (t) {
        if (t && t.id && t.lyrics) lyricsById[t.id] = t.lyrics;
      });
      renderFS();
    }).catch(function () { /* lyrics just stay hidden */ });
  }
  function renderFSLyrics() {
    if (!fsLyrics) return;
    if (!lyricsById) { fetchLyrics(); fsLyrics.hidden = true; return; }
    var text = currentId && lyricsById[currentId];
    if (text) {
      if (fsLyricsText) fsLyricsText.textContent = text;
      fsLyrics.hidden = false;
    } else {
      fsLyrics.hidden = true;
    }
  }
  function openFS() {
    if (!fsEl) return;
    fsEl.hidden = false;
    // lock the page behind the player: a drag on the overlay must not
    // scroll content that isn't in view. the lyrics/art panel inside
    // (.fs-mid) keeps its own scrolling; overscroll-behavior stops it
    // chaining to the body at the top/bottom. released in closeFS.
    document.documentElement.classList.add('fs-open');
    renderFS();
    if (vizOn) {
      if (fsViz) fsViz.hidden = false;
      if (vizLoaded) vizPost({ type: '343-viz', cmd: 'resume' });
      if (vizSource()) vizStartLoop();
    }
  }
  function closeFS() {
    if (fsEl) fsEl.hidden = true;
    document.documentElement.classList.remove('fs-open');
    setVizFullscreen(false);
    if (vizOn) {
      vizStopLoop();
      vizPost({ type: '343-viz', cmd: 'pause' });
    }
    // /listen/<id>/ pages are one song, not the library: closing the
    // player goes back to the library home instead of revealing the
    // bare listen page. the pathname check (not a flag) stays right
    // after in-app navigation away from the listen page.
    if (window.location.pathname.indexOf('/listen/') === 0) window.location.href = '/';
    // same for /playlist/<id>/ pages: one playlist, not the library.
    // ('/playlists/' does not match '/playlist/' — the char after
    // 'playlist' is 's' — so the index is unaffected.)
    if (window.location.pathname.indexOf('/playlist/') === 0) window.location.href = '/';
  }

  // ---- share to tacitus · remix on suno --------------------------------
  function shareText(t) {
    var url = SITE_ORIGIN + t.href;
    var txt = 'remix this track on Suno: ' + t.title + ' — ' + url;
    if (t.onSuno) {
      // suno tracks carry the clip id in their own url; matched
      // soundcloud tracks get the suno link appended so the clip is
      // identifiable from the share alone.
      if (t.source === 'soundcloud' && t.sunoClip) {
        txt += ' (on Suno: https://suno.com/song/' + t.sunoClip + ')';
      }
    } else {
      txt += ' (not on Suno yet)';
    }
    return txt;
  }
  function shareTrack(id) {
    var t = tracks[id];
    if (!t) return;
    var txt = shareText(t);
    if (navigator.share) {
      navigator.share({ title: 'la.playa — remix on Suno', text: txt }).catch(function () { /* dismissed */ });
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(
        function () { showToast('copied — paste it to tacitus'); },
        function () { showToast('copy failed'); }
      );
    } else {
      showToast('sharing is not available here');
    }
  }
  function copyLink(id) {
    var t = tracks[id];
    if (!t) return;
    // the share target is the /listen/<id> page: one song, full-screen
    // player, no library browsing needed. never the track page.
    var url = SITE_ORIGIN + '/listen/' + t.id + '/';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        function () { showToast('track link copied'); },
        function () { showToast('copy failed'); }
      );
    } else {
      showToast('copy not available here');
    }
  }
  function copyShortLink(id) {
    var t = tracks[id];
    if (!t || !t.shortId) return;
    // the compact alternative: /listen/<short>/, same page and same
    // behavior as the semantic link, just opaque. the semantic link
    // stays the default copy target — this is the opt-in short form.
    var url = SITE_ORIGIN + '/listen/' + t.shortId + '/';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        function () { showToast('short link copied'); },
        function () { showToast('copy failed'); }
      );
    } else {
      showToast('copy not available here');
    }
  }
  // ---- share sheet (dec 13, 2026) --------------------------------------
  // one entry point, full vs short link chosen inside: full is the
  // semantic /listen/<id>/, short is /listen/<8-char>/. copy always;
  // native share offered when the platform has it. visitor-safe —
  // remix stays its own oz-only entry. local files have no public
  // link, so the sheet refuses with the reason instead of copying
  // a dead url.
  var shareSheet = null;
  function closeShareSheet() {
    if (shareSheet) { shareSheet.remove(); shareSheet = null; }
  }
  function shareUrl(t, short) {
    return SITE_ORIGIN + '/listen/' + (short ? t.shortId : t.id) + '/';
  }
  function openShareSheet(id) {
    var t = tracks[id];
    if (!t) return;
    if (t.local) { showToast('local files have no public link to share'); return; }
    closeShareSheet();
    closeCtx();
    shareSheet = document.createElement('div');
    shareSheet.id = 'share-sheet';
    shareSheet.setAttribute('role', 'dialog');
    shareSheet.setAttribute('aria-label', 'share track');
    var h = document.createElement('h3');
    h.textContent = 'share — ' + t.title;
    shareSheet.appendChild(h);
    var sub = document.createElement('p');
    sub.className = 'sub';
    sub.textContent = shareUrl(t, false);
    shareSheet.appendChild(sub);
    function addBtn(label, fn, disabled) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (disabled) b.disabled = true;
      b.addEventListener('click', function () { closeShareSheet(); fn(); });
      shareSheet.appendChild(b);
      return b;
    }
    addBtn('copy full link', function () { copyLink(id); });
    addBtn(t.shortId ? 'copy short link' : 'copy short link (none yet)',
      function () { copyShortLink(id); }, !t.shortId);
    if (navigator.share) {
      addBtn('share full link…', function () {
        navigator.share({ title: 'la.playa — ' + t.title, url: shareUrl(t, false) })
          .catch(function () { /* dismissed */ });
      });
      if (t.shortId) addBtn('share short link…', function () {
        navigator.share({ title: 'la.playa — ' + t.title, url: shareUrl(t, true) })
          .catch(function () { /* dismissed */ });
      });
    }
    var close = addBtn('close', function () {});
    close.className = 'close';
    document.body.appendChild(shareSheet);
  }
  window.__share = { open: openShareSheet, close: closeShareSheet };
  function copyPlaylistLink(id) {
    // the share target is the /playlist/<id> page: the playlist,
    // full-screen player, no library browsing needed.
    var url = SITE_ORIGIN + '/playlist/' + encodeURIComponent(id) + '/';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        function () { showToast('playlist link copied'); },
        function () { showToast('copy failed'); }
      );
    } else {
      showToast('copy not available here');
    }
  }

  // ---- playlists ---------------------------------------------------------
  function api(path, opts) {
    return fetch(path, opts).then(function (r) { return r.json(); });
  }
  // ---- full registry (playlists page) ----------------------------------
  // /playlists/ has no track list at load, so the registry is empty and
  // playPlaylist would find nothing. fetch /data.json once and register
  // every track on detached anchors (addPlusButton skips anchors with
  // no parent); rows rendered later re-point the entry at the real link.
  var fullRegistryPromise = null;
  function registerDataList(list) {
    (Array.isArray(list) ? list : []).forEach(function (t) {
      if (!t || !t.id || !t.audio_url) return;
      var a = document.createElement('a');
      a.className = 't';
      a.setAttribute('data-id', t.id);
      a.setAttribute('data-url', t.audio_url);
      a.setAttribute('data-dur', String(t.duration_ms || 0));
      a.setAttribute('data-artist', t.artist || '');
      a.setAttribute('data-source', t.source || '');
      a.setAttribute('href', '/track/' + (t.slug || '') + '/');
      if (t.suno_clip_id) a.setAttribute('data-suno-clip', t.suno_clip_id);
      else if (t.source === 'suno') a.setAttribute('data-suno-clip', t.id.slice(5));
      if (t.album) a.setAttribute('data-album', t.album);
      if (t.cover_url) a.setAttribute('data-cover', t.cover_url);
      if (t.added) a.setAttribute('data-added', '1');
      if (t.year) a.setAttribute('data-year', String(t.year));
      if (t.created_at) a.setAttribute('data-created', String(t.created_at));
      if (t.track_number) a.setAttribute('data-track', String(t.track_number));
      if (t.short_id) a.setAttribute('data-short', t.short_id);
      var titleEl = document.createElement('span');
      titleEl.className = 't-title';
      titleEl.textContent = t.title || '';
      a.appendChild(titleEl);
      registerRow(a);
    });
  }
  function ensureFullRegistry() {
    if (fullRegistryPromise) return fullRegistryPromise;
    fullRegistryPromise = fetchDataJson().then(registerDataList)
      .catch(function () { /* registry stays partial; lists still render */ });
    return fullRegistryPromise;
  }
  // html/data skew escape hatch (dec 11, 2026): navigations are
  // network-first but /data.json is stale-while-revalidate in the
  // service worker, so right after a cron rebuild the page can name
  // a just-added artist the registry doesn't know yet (expand ->
  // "no tracks here"). on a registry miss, fetch ?fresh=1 (the sw
  // treats it network-first and re-seeds its cache), re-register,
  // and let the caller retry once. throttled: at most one fresh
  // fetch per 30s, so a genuinely-empty result can't loop.
  var lastFreshRegistryAt = 0;
  var freshRegistryPromise = null;
  function refreshFullRegistry() {
    var now = Date.now();
    if (freshRegistryPromise && now - lastFreshRegistryAt < 30000) {
      return freshRegistryPromise;
    }
    lastFreshRegistryAt = now;
    freshRegistryPromise = fetch('/data.json?fresh=1')
      .then(function (r) { return r.json(); })
      .then(function (list) {
        dataJsonPromise = Promise.resolve(list);
        registerDataList(list);
        fullRegistryPromise = Promise.resolve();
      })
      .catch(function () { /* offline/stale: registry unchanged */ });
    return freshRegistryPromise;
  }
  // pre-rename artist names stay searchable (mirrors build.py /
  // _ssr.js SEARCH_ALIASES): hgc <- 888hgc (dec 17), ożmøs <-
  // ozmos (dec 18, ożmøs canonical).
  function searchAliasFor(artist) {
    if (artist === 'hgc') return ' 888hgc';
    if (artist === 'ożmøs') return ' ozmos';
    return '';
  }
  // one track row, as the static pages render it — same classes and
  // data attributes, so the delegated list wiring and the registry
  // treat it exactly like a build-time row.
  function playlistTrackRow(t) {
    var li = document.createElement('li');
    li.setAttribute('data-title', ((t.title || '') + ' ' + (t.artist || '') +
      searchAliasFor(t.artist)).toLowerCase());
    var a = document.createElement('a');
    a.className = 't has-artist';
    a.href = t.href;
    a.setAttribute('data-id', t.id);
    a.setAttribute('data-url', t.audioUrl);
    a.setAttribute('data-dur', String(t.durationMs || 0));
    a.setAttribute('data-artist', t.artist || '');
    a.setAttribute('data-source', t.source || '');
    if (t.sunoClip) a.setAttribute('data-suno-clip', t.sunoClip);
    if (t.album) a.setAttribute('data-album', t.album);
    if (t.cover) a.setAttribute('data-cover', t.cover);
    if (t.added) a.setAttribute('data-added', '1');
    if (t.year) a.setAttribute('data-year', String(t.year));
    if (t.createdAt) a.setAttribute('data-created', String(t.createdAt));
    if (t.trackNumber) a.setAttribute('data-track', String(t.trackNumber));
    if (t.shortId) a.setAttribute('data-short', t.shortId);
    var title = document.createElement('span');
    title.className = 't-title';
    title.textContent = t.title;
    var art = document.createElement('span');
    art.className = 't-artist';
    art.textContent = t.artist;
    var src = document.createElement('span');
    src.className = 'src';
    src.textContent = t.source;
    var durSpan = document.createElement('span');
    durSpan.className = 'dur';
    durSpan.textContent = '[' + fmt(t.durationMs / 1000) + ']';
    a.appendChild(title);
    a.appendChild(art);
    a.appendChild(src);
    a.appendChild(durSpan);
    li.appendChild(a);
    return li;
  }
  // instant first paint (oz 2026-12-22: "why doesn't the playlist
  // page load up with the playlists prepopulated"): the last api
  // list paints immediately from localStorage, then revalidates.
  // names/counts are all the rows need; the registry only backs
  // the track expanders, so nothing here waits on it.
  var PL_CACHE_KEY = 'player:playlists-cache-v1';
  function cachedPlaylists() {
    try {
      var raw = localStorage.getItem(PL_CACHE_KEY);
      var d = raw && JSON.parse(raw);
      return (d && Array.isArray(d.playlists)) ? d.playlists : null;
    } catch (e) { return null; }
  }
  function renderPlaylists() {
    if (!plSec || !plList) return;
    plSec.hidden = false;
    var cached = cachedPlaylists();
    if (cached && cached.length) paintPlaylists(cached);
    ensureFullRegistry();
    api('/api/player/playlists').then(function (d) {
      var lists = (d && d.playlists) || [];
      try {
        localStorage.setItem(PL_CACHE_KEY,
          JSON.stringify({ playlists: lists }));
      } catch (e) {}
      paintPlaylists(lists);
    }).catch(function () { /* cached paint stands; library still works */ });
  }
  function paintPlaylists(listsIn) {
      var lists = (listsIn || []).slice();
      lists.forEach(function (p, i) { p._orig = i; });
      if (window.TrackSort) {
        lists = TrackSort.sortPlaylists(lists,
          playlistSortPref.field, playlistSortPref.dir);
      }
      plList.innerHTML = '';
      if (plEmpty) plEmpty.style.display = lists.length ? 'none' : '';
      lists.forEach(function (p) {
        // mobile-first row (oz dec 22, 2026: "this playlist layout
        // is terrible" — the name was squeezed beside the buttons,
        // wrapping word-by-word): name full width with the count
        // inline, actions compact on their own line under it.
        var li = document.createElement('li');
        li.className = 'pl-row';
        li.setAttribute('data-pl-id', p.id);
        li.setAttribute('data-title', String(p.name || '').toLowerCase());
        li.setAttribute('data-pl-name', p.name || '');
        li.setAttribute('data-pl-count', String(p.track_count || 0));
        li.setAttribute('data-pl-orig', String(p._orig || 0));
        if (p.created_at) {
          li.setAttribute('data-pl-created', p.created_at);
        }
        var head = document.createElement('div');
        head.className = 'pl-head';
        // the name is a link to the share page, so the row opens
        // exactly what a recipient sees.
        var name = document.createElement('a');
        name.className = 'pl-name';
        name.href = '/playlist/' + encodeURIComponent(p.id) + '/';
        name.textContent = p.name;
        var count = document.createElement('span');
        count.className = 'pl-count';
        // partial downloaded playlists list present/total.
        count.textContent = p.track_count +
          (p.total_count && p.total_count > p.track_count
            ? '/' + p.total_count : '') +
          ' track' + (p.track_count === 1 && !p.total_count ? '' : 's');
        head.appendChild(name);
        head.appendChild(count);
        var actions = document.createElement('div');
        actions.className = 'pl-actions';
        var playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'pl-play';
        playBtn.textContent = 'play';
        playBtn.addEventListener('click', function () { playPlaylist(p.id); });
        var copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.textContent = 'copy';
        copyBtn.setAttribute('aria-label', 'copy link');
        copyBtn.addEventListener('click', function () { copyPlaylistLink(p.id); });
        var dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.textContent = 'download';
        dlBtn.setAttribute('aria-label', 'download playlist for offline');
        dlBtn.addEventListener('click', function () {
          ensureFullRegistry().then(function () {
            return api('/api/player/playlist?id=' + encodeURIComponent(p.id));
          }).then(function (d2) {
            downloadTracks((d2 && d2.playlist && d2.playlist.tracks) || []);
          }).catch(function () { showToast('could not load the playlist'); });
        });
        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.textContent = 'delete';
        delBtn.className = 'danger';
        delBtn.addEventListener('click', function () {
          // two-step inline confirm: window.confirm is suppressed in
          // some browsers/webviews (the delete silently did nothing),
          // so the button arms itself instead of asking the browser.
          if (delBtn.getAttribute('data-armed')) {
            fetch('/api/player/playlist?id=' + encodeURIComponent(p.id), { method: 'DELETE' })
              .then(function () { renderPlaylists(); });
            return;
          }
          delBtn.setAttribute('data-armed', '1');
          delBtn.textContent = 'confirm delete?';
          setTimeout(function () {
            if (delBtn.parentNode) {
              delBtn.removeAttribute('data-armed');
              delBtn.textContent = 'delete';
            }
          }, 5000);
        });
        actions.appendChild(playBtn);
        actions.appendChild(dlBtn);
        actions.appendChild(copyBtn);
        // system playlists (incl. downloaded sys:dl) are derived —
        // delete is a server no-op on them, so no button.
        if (!p.system) actions.appendChild(delBtn);
        li.appendChild(head);
        li.appendChild(actions);
        // the playlist's tracks, behind an expander — loaded once, on
        // first open, from the playlist detail + the full registry.
        var det = document.createElement('details');
        det.className = 'pl-tracks';
        var sum = document.createElement('summary');
        // count lives inline with the playlist name in the head row;
        // the expander label stays bare (oz 2026-12-22).
        sum.textContent = 'tracks';
        det.appendChild(sum);
        var tul = document.createElement('ul');
        tul.className = 'tracks';
        det.appendChild(tul);
        li.appendChild(det);
        var loaded = false;
        det.addEventListener('toggle', function () {
          if (!det.open || loaded) return;
          loaded = true;
          api('/api/player/playlist?id=' + encodeURIComponent(p.id)).then(function (d2) {
            var ids = (d2 && d2.playlist && d2.playlist.tracks) || [];
            if (!ids.length) {
              tul.innerHTML = '<li><span class="sub">empty playlist.</span></li>';
              return;
            }
            ids.forEach(function (tid) {
              var t = tracks[tid];
              if (!t) return;
              tul.appendChild(playlistTrackRow(t));
            });
            window.__playerRegisterRows(tul);
            wireTrackList(tul);
            applyPaging(tul);
            if (sortPref.field !== 'none') applyLibrarySort();
          }).catch(function () {
            tul.innerHTML = '<li><span class="sub">couldn\u2019t load these tracks.</span></li>';
          });
        });
        plList.appendChild(li);
      });
      applyPaging(plList);
  }
  function playPlaylist(id, shuffleWanted) {
    return api('/api/player/playlist?id=' + encodeURIComponent(id)).then(function (d) {
      var ids = (d && d.playlist && d.playlist.tracks) || [];
      ids = ids.filter(function (tid) { return tracks[tid]; });
      if (!ids.length) return false;
      queue = ids.slice();
      queuePos = 0;
      if (shuffleWanted && queue.length > 1) {
        // remote play-playlist shuffle: whole queue shuffled, base
        // kept so unshuffle restores playlist order (toggleShuffle's
        // own bookkeeping shape).
        baseQueue = queue.slice();
        for (var i = queue.length - 1; i > 0; i--) {
          var j = Math.floor(Math.random() * (i + 1));
          var tmp = queue[i]; queue[i] = queue[j]; queue[j] = tmp;
        }
        shuffleOn = true;
      } else {
        baseQueue = null;
        shuffleOn = false;
      }
      if (stationControl()) {
        renderQueueSheet();
        updateNbQpos();
        radioSendIntent('playlist',
          { tracks: queue.slice(), targetId: queue[0], targetIdx: 0 });
        return true;
      }
      loadTrack(queue[0], true);
      return true;
    });
  }
  // ---- shared playlist page ------------------------------------------
  // /playlist/<id>/ is one static shell (build.py); the playlist itself
  // lives on the server, so the id comes from the pathname (or null
  // for the bare /playlist/ url) and the playlist loads by fetch.
  // unknown ids and deleted playlists show a clean "playlist not
  // found" state, never a broken player. an empty playlist shows its
  // name and no player. playback still needs the tap on the big play
  // button (autoplay needs a gesture); media session is wired by
  // loadTrack, like any other track.
  // manual ids (pl_…) and derived system ids (sys:all, sys:sc:<slug>,
  // sys:artist:<name with spaces>, sys:dl:youtube:<id>) both open
  // here — the api resolves both. dec 23 2026: this regex only
  // allowed pl_, so every system playlist name click (all 50 listed)
  // landed on "playlist not found" without ever asking the api.
  var PL_SHARE_ID_RE = /^(?:pl_[a-z0-9]+|sys:[^/\u0000-\u001f]+)$/;
  function initPlaylistShare(id) {
    var nameEl = document.getElementById('pl-share-name');
    var metaEl = document.getElementById('pl-share-meta');
    var copyBtn = document.getElementById('pl-share-copy');
    var listEl = document.getElementById('pl-share-list');
    function notFound() {
      if (nameEl) nameEl.textContent = 'playlist not found';
      if (metaEl) metaEl.textContent = 'no playlist with this id — it may have been deleted.';
      if (copyBtn) copyBtn.hidden = true;
    }
    if (!id) {
      if (nameEl) nameEl.textContent = 'playlists';
      if (metaEl) metaEl.textContent = 'pick one from the list.';
      if (copyBtn) copyBtn.hidden = true;
      return;
    }
    if (!PL_SHARE_ID_RE.test(id)) { notFound(); return; }
    if (copyBtn) copyBtn.addEventListener('click', function () {
      // the label flips to 'copied', like the copy link button on
      // track pages (assets/player.js).
      var reset = function (label) {
        setTimeout(function () { copyBtn.textContent = 'copy link'; }, 2000);
        copyBtn.textContent = label;
      };
      var url = SITE_ORIGIN + '/playlist/' + encodeURIComponent(id) + '/';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(
          function () { reset('copied'); },
          function () { reset('copy failed'); }
        );
      } else {
        reset('copy not available');
      }
    });
    // the share page has no track list at load, so the registry is
    // empty until the full library loads — same as /playlists/.
    ensureFullRegistry().then(function () {
      api('/api/player/playlist?id=' + encodeURIComponent(id)).then(function (d) {
        var pl = (d && d.playlist) || null;
        if (!pl) { notFound(); return; }
        if (nameEl) nameEl.textContent = pl.name || 'playlist';
        document.title = (pl.name || 'playlist') + ' | la.playa';
        var ids = (pl.tracks || []).filter(function (tid) { return tracks[tid]; });
        if (metaEl) metaEl.textContent = ids.length + ' track' + (ids.length === 1 ? '' : 's');
        if (!ids.length) return; // empty playlist: name and no player.
        if (listEl) {
          ids.forEach(function (tid) { listEl.appendChild(playlistTrackRow(tracks[tid])); });
          window.__playerRegisterRows(listEl);
          wireTrackList(listEl);
          applyPaging(listEl);
          injectLibrarySortBar();
          if (sortPref.field !== 'none') applyLibrarySort();
        }
        queue = ids.slice();
        queuePos = 0;
        baseQueue = null;
        loadTrack(queue[0], false);
        openFS();
      }).catch(function () { notFound(); });
    });
  }
  function createPlaylist(name, done) {
    return fetch('/api/player/playlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.ok) {
        renderPlaylists();
        if (done) done(d.playlist);
      }
      return d;
    });
  }
  function closeChooser() {
    if (chooser && chooser.parentNode) chooser.parentNode.removeChild(chooser);
    chooser = null;
  }
  function openChooser(trackIds, onDone) {
    closeChooser();
    trackIds = (trackIds || []).filter(function (id) {
      return tracks[id] && !tracks[id].local;
    });
    if (!trackIds.length) return;
    var first = tracks[trackIds[0]];
    chooser = document.createElement('div');
    chooser.id = 'pl-chooser';
    chooser.setAttribute('role', 'dialog');
    chooser.setAttribute('aria-label', 'add to playlist');
    var h = document.createElement('h3');
    h.textContent = trackIds.length === 1
      ? 'add "' + first.title + '" to…'
      : 'add ' + trackIds.length + ' tracks to…';
    chooser.appendChild(h);
    var ul = document.createElement('ul');
    chooser.appendChild(ul);
    function addAll(plId) {
      var adds = trackIds.map(function (tid) {
        return fetch('/api/player/playlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: plId, action: 'add', track_id: tid }),
        });
      });
      return Promise.all(adds).then(function () {
        closeChooser();
        renderPlaylists();
        if (onDone) onDone();
      });
    }
    api('/api/player/playlists').then(function (d) {
      var lists = (d && d.playlists) || [];
      if (!lists.length) {
        var li0 = document.createElement('li');
        li0.textContent = 'no playlists yet — make one below.';
        li0.className = 'sub';
        ul.appendChild(li0);
      }
      lists.forEach(function (p) {
        var li = document.createElement('li');
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = p.name + ' (' + p.track_count + ')';
        b.addEventListener('click', function () { addAll(p.id); });
        li.appendChild(b);
        ul.appendChild(li);
      });
    });
    var row = document.createElement('div');
    row.className = 'row';
    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'new playlist name';
    input.maxLength = 100;
    input.setAttribute('aria-label', 'new playlist name');
    var addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.textContent = 'create + add';
    addBtn.addEventListener('click', function () {
      var name = input.value.trim();
      if (!name) return;
      createPlaylist(name, function (pl) { addAll(pl.id); });
    });
    row.appendChild(input);
    row.appendChild(addBtn);
    chooser.appendChild(row);
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.textContent = 'close';
    close.addEventListener('click', closeChooser);
    chooser.appendChild(close);
    document.body.appendChild(chooser);
    input.focus();
  }

  // ---- context menu + long-press -----------------------------------------
  function closeCtx() {
    if (ctxEl) ctxEl.hidden = true;
    ctxId = null;
    lpFired = false;
  }
  function openCtx(id, x, y) {
    var t = tracks[id];
    if (!t || !ctxEl) return;
    closeCtx();
    ctxId = id;
    ctxEl.innerHTML = '';
    var h = document.createElement('h3');
    h.textContent = t.title;
    ctxEl.appendChild(h);
    var items = [
      ['play now', function () { closeCtx(); playFromList(id); }],
      ['play next', function () { closeCtx(); playNextItem(id); }],
      ['add to queue', function () { closeCtx(); addToQueue(id); }],
    ];
    if (t.local) {
      // local file: no server surfaces (playlist/share/copy), just
      // removal from this device. remix is listed for oz so the
      // tap explains itself instead of the entry silently missing.
      if (ozToken()) {
        items.push(['remix…', function () {
          closeCtx(); openRemixConfirm(id);
        }]);
      }
      items.push(['remove local file', function () {
        closeCtx();
        if (window.PlayerOffline) {
          window.PlayerOffline.removeLocal(id).then(function () {
            showToast('removed "' + t.title + '" from this device');
            if (window.PlayerOffline.renderLocalPage) {
              window.PlayerOffline.renderLocalPage();
            }
          });
        }
      }]);
    } else {
      var saved = window.PlayerOffline &&
        window.PlayerOffline.isDownloaded(id);
      items.push(saved
        ? ['remove offline download', function () {
            closeCtx();
            window.PlayerOffline.removeDownload(id).then(function () {
              showToast('removed the offline copy of "' + t.title + '"');
            });
          }]
        : ['download for offline', function () {
            closeCtx(); downloadTracks([id]);
          }]);
      items.push(['add to playlist…', function () {
        closeCtx(); openChooser([id]);
      }]);
      // remix (dec 11, 2026): oz-token browsers fire the bidipoqo
      // job directly; everyone else keeps the manual share sheet.
      if (ozToken()) {
        items.push(['remix…', function () {
          closeCtx(); openRemixConfirm(id);
        }]);
      } else {
        items.push([t.onSuno
          ? 'share to tacitus · remix on suno'
          : 'share to tacitus · remix on suno (not on suno yet)',
         function () { closeCtx(); shareTrack(id); }]);
      }
      items.push(['share…', function () {
        closeCtx(); openShareSheet(id);
      }]);
    }
    items.push(['select multiple', function () { closeCtx(); enterSelect(id); }]);
    // when the tap setting is "add", a plain tap never replaces the
    // queue — so the menu offers the replace path explicitly, right
    // after "play now". with the default "replace" the existing "add
    // to queue" item below is already the non-default option, so
    // nothing is added.
    if (settings.tap === 'add') {
      items.splice(1, 0, ['replace queue with this view', function () { closeCtx(); playFromList(id); }]);
    }
    // tag editor + re-tagging (dec 11, 2026): downloaded tracks only,
    // live /add session only (tagsOffered) — the manual escape hatch
    // for pond tagging mistakes, plus the automation re-run beside
    // it. visitors and dead-session browsers never see either entry.
    if (t.added && tagsOffered()) {
      items.push(['edit tags…', function () {
        closeCtx(); openTagEditor(id);
      }]);
      items.push(['re-run tagging…', function () {
        closeCtx(); openRetagConfirm([id]);
      }]);
    }
    // delete is offered only for downloaded tracks, and only to an
    // oz browser (deleteOffered): with a live /add session it deletes
    // in place; known-oz with a dead session it routes to /add/ to
    // log in first, toast saying why. visitors never see the entry
    // at all, not even a disabled one.
    if (t.added && deleteOffered()) {
      items.push(['delete from library', function () {
        closeCtx();
        if (addAuthed) { deleteLibraryTrack(id); return; }
        showToast('log in at /add to delete downloaded tracks');
        spaNavigate('/add/', true);
      }]);
    }
    items.forEach(function (it) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = it[0];
      b.addEventListener('click', it[1]);
      ctxEl.appendChild(b);
    });
    ctxEl.hidden = false;
    var w = 260, hgt = 340;
    var left = Math.max(8, Math.min(x || 8, window.innerWidth - w - 8));
    var top = Math.max(8, Math.min(y || 8, window.innerHeight - hgt - 8));
    ctxEl.style.left = left + 'px';
    ctxEl.style.top = top + 'px';
  }

  // ---- delete a downloaded track --------------------------------------
  // the same call as /add's delete button (assets/add.js): a native
  // confirm showing the title — the row under the finger shifts after
  // a delete, so the title in the dialog is the check against a
  // mis-tap — then POST /api/delete with the session cookie. the row
  // comes out of the dom only after the service confirms, and the
  // group count drops by one. the track is gone from the built library
  // on the next rebuild; the client never rewrites the index. the
  // registry entry stays (detached link): visibleIds() already drops
  // it via isConnected, and a queued or playing reference still
  // resolves instead of breaking lookups.
  function bumpGroupCount(li) {
    var d = li && li.closest('details.group');
    var c = d && d.querySelector('summary .count');
    if (!c) return; // flat lists (artist / album / files) show no count
    var m = c.textContent.match(/(\d+)/);
    if (!m) return;
    var n = Math.max(0, parseInt(m[1], 10) - 1);
    c.textContent = '(' + n + (n === 1 ? ' track)' : ' tracks)');
  }
  function deleteLibraryTrack(id) {
    var t = tracks[id];
    if (!t || !t.added || !ADD_SERVICE) return;
    if (!window.confirm('delete "' + (t.title || id) + '" from the library? the mp3 and cover are removed from the disk.')) return;
    fetch(ADD_SERVICE + '/api/delete', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id }),
    }).then(function (r) {
      return r.json().then(function (d) { return { status: r.status, body: d }; });
    }).then(function (res) {
      var d = res.body || {};
      if (d.error) {
        // the service error, verbatim. a 401 also means the session is
        // gone, so the entry switches to routing to /add/ to log in
        // (deleteOffered still holds for a known-oz browser).
        if (res.status === 401) addAuthed = false;
        showToast(d.error);
        return;
      }
      var li = t.link && t.link.closest('li');
      if (li) {
        bumpGroupCount(li);
        if (li.parentNode) li.parentNode.removeChild(li);
      }
      if (selected[id]) { delete selected[id]; updateSelbar(); }
      // drop it from the in-memory queue so next never loads a deleted
      // file; the playing track itself is left alone if it was this one.
      var qi = queue.indexOf(id);
      if (qi > -1) {
        queue.splice(qi, 1);
        if (qi <= queuePos) queuePos -= 1;
        if (baseQueue) {
          var bi = baseQueue.indexOf(id);
          if (bi > -1) baseQueue.splice(bi, 1);
        }
        updateNbQpos();
        renderQueueSheet();
        if (stationControl()) {
          radioSendIntent('queue-sync', { silent: true });
        }
      }
      showToast('deleted ' + (t.title || id) + '.');
    }).catch(function () { showToast('could not delete it — try again.'); });
  }

  // ---- tag editor + re-tagging (dec 11, 2026) -------------------------
  // manual escape hatch for pond tagging mistakes (artist/title swaps,
  // uploader-as-artist) plus the automation re-run beside it. pond owns
  // the write side; this is the player ui against the confirmed
  // contract:
  //   POST {ADD}/api/tags {id, artist?, title?, album?, year?,
  //     track_number?, lyrics?} -> updated library entry
  //   POST {ADD}/api/tags {ids:[...], set:{artist?, album?}}
  //     -> {results:[{id, ok, entry?|error?}]}
  //   POST {ADD}/api/retag {ids:[...]} | {all:true} [, force:true]
  //     -> {job_id, queued}; GET {ADD}/api/retag/<job_id>
  //     -> {state, done, total, changed, skipped_manual, errors}
  // auth is the /add session cookie, same as /api/delete. manual edits
  // are recorded pond-side (tag_source:"manual") and automation never
  // overwrites them unless force is explicitly checked. gating:
  // downloaded tracks + live session only (tagsOffered above).
  var tagSheet = null;
  function refreshTagAffordances() {
    var offered = tagsOffered();
    if (selTags) selTags.hidden = !offered;
    if (selRetag) selRetag.hidden = !offered;
    // library-level re-tag lives in settings; the section ships hidden
    // in the markup and only a live-session browser ever sees it. spa
    // swaps recreate the section, so this runs on auth resolve and
    // after every content swap (see spaNavigate).
    var sec = document.getElementById('library-tags');
    if (sec) {
      sec.hidden = !offered;
      var btn = sec.querySelector('#retag-library');
      if (btn && !btn.dataset.wired) {
        btn.dataset.wired = '1';
        btn.addEventListener('click', function () { openRetagConfirm(null); });
      }
    }
  }
  window.__playerTagsOffered = tagsOffered;

  function addServiceJson(path, payload) {
    var opts = { credentials: 'include' };
    if (payload !== undefined) {
      opts.method = 'POST';
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(payload);
    }
    return fetch(ADD_SERVICE + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; })
        .then(function (d) { return { status: r.status, body: d || {} }; });
    });
  }
  // a 401 mid-edit means the session died: flip the flag so every tag
  // affordance disappears instead of erroring repeatedly.
  function noteTagAuthFailure(status) {
    if (status === 401) { addAuthed = false; refreshTagAffordances(); }
  }

  // apply a pond library entry to the registry + every rendered row,
  // regrouping artist membership in place — no reload. fields absent
  // from the entry are left alone; explicit null/'' clears optionals.
  function applyTagEntry(id, entry) {
    var t = tracks[id];
    if (!t || !entry) return;
    var oldArtist = t.artist || '';
    if (entry.title != null) t.title = String(entry.title);
    if (entry.artist != null) t.artist = String(entry.artist);
    if ('album' in entry) t.album = entry.album ? String(entry.album) : '';
    if ('year' in entry) t.year = entry.year ? String(entry.year) : '';
    if ('track_number' in entry) {
      t.trackNumber = entry.track_number ? String(entry.track_number) : '';
    }
    if ('lyrics' in entry && lyricsById) {
      if (entry.lyrics) lyricsById[id] = String(entry.lyrics);
      else delete lyricsById[id];
    }
    document.querySelectorAll('a.t[data-id="' + cssEscapeId(id) + '"]')
      .forEach(function (a) { paintRowFromRegistry(a, t); });
    if ((t.artist || '') !== oldArtist) {
      regroupArtist(id, oldArtist, t.artist || '', t.source);
    }
    if (currentId === id) {
      if (nbTitle) nbTitle.textContent = t.title;
      if (nbArtist) nbArtist.textContent = t.artist;
      updateMediaSession(t);
      renderFS();
    }
    renderQueueSheet();
  }
  function cssEscapeId(id) {
    return String(id).replace(/["\\]/g, '\\$&');
  }
  function paintRowFromRegistry(a, t) {
    a.setAttribute('data-artist', t.artist || '');
    if (t.album) a.setAttribute('data-album', t.album);
    else a.removeAttribute('data-album');
    if (t.year) a.setAttribute('data-year', t.year);
    else a.removeAttribute('data-year');
    if (t.trackNumber) a.setAttribute('data-track', t.trackNumber);
    else a.removeAttribute('data-track');
    var titleEl = a.querySelector('.t-title');
    if (titleEl) titleEl.textContent = t.title;
    var artistEl = a.querySelector('.t-artist');
    if (artistEl) artistEl.textContent = t.artist;
    var li = a.closest('li');
    if (li) {
      li.setAttribute('data-title',
        (t.title + ' ' + t.artist + searchAliasFor(t.artist) + ' ' +
          (t.album || '')).toLowerCase());
    }
  }
  // artist membership on the index lives in li.artist-row sections
  // (soundcloud/youtube) with expandable track sublists; counts there
  // span all sources. move the row between expanded sublists when both
  // sides are rendered, adjust counts + filter text either way. a
  // brand-new artist has no row until the next rebuild — the track
  // still shows correctly everywhere it already sits.
  function regroupArtist(id, oldArtist, newArtist, source) {
    document.querySelectorAll('li.artist-row').forEach(function (li) {
      var name = li.getAttribute('data-artist') || '';
      if (name !== oldArtist && name !== newArtist) return;
      var delta = name === newArtist ? 1 : -1;
      var count = li.querySelector(':scope > a .count, .artist-row-head a .count');
      if (count) {
        var m = count.textContent.match(/(\d+)/);
        if (m) {
          var n = Math.max(0, parseInt(m[1], 10) + delta);
          count.textContent = '(' + n + (n === 1 ? ' track)' : ' tracks)');
        }
      }
    });
    var t = tracks[id];
    document.querySelectorAll('ul.artist-tracks').forEach(function (ul) {
      var row = ul.closest('li.artist-row');
      if (!row) return;
      var name = row.getAttribute('data-artist') || '';
      var li = ul.querySelector('a.t[data-id="' + cssEscapeId(id) + '"]');
      li = li && li.closest('li');
      if (name === oldArtist && li) li.parentNode.removeChild(li);
      if (name === newArtist && !li && t &&
          (row.getAttribute('data-source') || '') === source) {
        ul.appendChild(playlistTrackRow(t));
        window.__playerRegisterRows(ul);
        wireTrackList(ul);
        reorderRegistry();
        markPlayingRow();
      }
    });
  }
  // after a re-tag job: registry was refreshed from /data.json, so
  // repaint every connected row + artist counts from it and drop
  // expanded-sublist rows whose artist no longer matches the section.
  function refreshRowsFromRegistry() {
    document.querySelectorAll('a.t[data-id]').forEach(function (a) {
      var t = tracks[a.getAttribute('data-id')];
      if (t) paintRowFromRegistry(a, t);
    });
    var counts = {};
    order.forEach(function (id) {
      var t = tracks[id];
      if (t && t.artist) counts[t.artist] = (counts[t.artist] || 0) + 1;
    });
    document.querySelectorAll('li.artist-row').forEach(function (li) {
      var name = li.getAttribute('data-artist') || '';
      var count = li.querySelector('.count');
      if (count && counts[name] != null) {
        var n = counts[name];
        count.textContent = '(' + n + (n === 1 ? ' track)' : ' tracks)');
      }
      var ul = li.querySelector(':scope > ul.artist-tracks');
      if (ul) {
        ul.querySelectorAll('a.t[data-id]').forEach(function (a) {
          var t = tracks[a.getAttribute('data-id')];
          if (t && t.artist !== name) {
            var rowLi = a.closest('li');
            if (rowLi) rowLi.parentNode.removeChild(rowLi);
          }
        });
      }
    });
    if (currentId && tracks[currentId]) {
      if (nbTitle) nbTitle.textContent = tracks[currentId].title;
      if (nbArtist) nbArtist.textContent = tracks[currentId].artist;
      renderFS();
    }
    renderQueueSheet();
  }

  // ---- sheet shell (editor / bulk / retag confirm share it) ----------
  function closeTagSheet() {
    if (tagSheet && tagSheet.parentNode) {
      tagSheet.parentNode.removeChild(tagSheet);
    }
    tagSheet = null;
  }
  function openTagSheet(label, heading) {
    closeTagSheet();
    closeChooser();
    var sheet = document.createElement('div');
    sheet.id = 'tag-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', label);
    var h = document.createElement('h3');
    h.textContent = heading;
    sheet.appendChild(h);
    var err = document.createElement('p');
    err.className = 'tag-err';
    err.hidden = true;
    sheet.appendChild(err);
    document.body.appendChild(sheet);
    tagSheet = sheet;
    return {
      sheet: sheet,
      error: function (msg) {
        err.textContent = msg || '';
        err.hidden = !msg;
      },
    };
  }
  function tagField(sheet, labelText, value, opts) {
    opts = opts || {};
    var wrap = document.createElement('label');
    wrap.className = 'tag-field';
    var span = document.createElement('span');
    span.textContent = labelText;
    wrap.appendChild(span);
    var input = document.createElement(opts.textarea ? 'textarea' : 'input');
    if (!opts.textarea) input.type = 'text';
    if (opts.textarea) input.rows = 6;
    if (opts.inputMode) input.setAttribute('inputmode', opts.inputMode);
    if (!opts.textarea) input.maxLength = 300;
    input.value = value || '';
    input.setAttribute('aria-label', labelText);
    wrap.appendChild(input);
    sheet.appendChild(wrap);
    return input;
  }
  function tagSheetButtons(sheet, saveLabel, onSave) {
    var row = document.createElement('div');
    row.className = 'tag-btns';
    var save = document.createElement('button');
    save.type = 'button';
    save.className = 'tag-save';
    save.textContent = saveLabel;
    save.addEventListener('click', onSave);
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'tag-cancel';
    cancel.textContent = 'cancel';
    cancel.addEventListener('click', closeTagSheet);
    row.appendChild(save);
    row.appendChild(cancel);
    sheet.appendChild(row);
    return save;
  }

  // ---- single-track editor ---------------------------------------------
  // only changed fields are sent: year/track/lyrics may be unknown to
  // the client (not in the registry), and an untouched blank must mean
  // "leave it", never "clear it". clearing a prefilled optional sends
  // '' explicitly, which the service treats as clear.
  function openTagEditor(id) {
    var t = tracks[id];
    if (!t || !t.added || !tagsOffered()) return;
    var ui = openTagSheet('edit tags', 'edit tags — ' + t.title);
    var artist = tagField(ui.sheet, 'artist', t.artist);
    var title = tagField(ui.sheet, 'title', t.title);
    var album = tagField(ui.sheet, 'album', t.album);
    var year = tagField(ui.sheet, 'year', t.year, { inputMode: 'numeric' });
    var trackNo = tagField(ui.sheet, 'track number', t.trackNumber,
      { inputMode: 'numeric' });
    var lyrics = tagField(ui.sheet, 'lyrics',
      (lyricsById && lyricsById[id]) || '', { textarea: true });
    var initial = {
      artist: artist.value, title: title.value, album: album.value,
      year: year.value, track_number: trackNo.value, lyrics: lyrics.value,
    };
    var lyricsTouched = false;
    lyrics.addEventListener('input', function () { lyricsTouched = true; });
    if (!lyricsById) {
      // lyrics live in /data.json; fill in when it lands, unless oz
      // already started typing over the blank.
      fetchLyrics();
      var fill = setInterval(function () {
        if (!tagSheet) { clearInterval(fill); return; }
        if (lyricsById) {
          clearInterval(fill);
          if (!lyricsTouched && lyricsById[id]) {
            lyrics.value = lyricsById[id];
            initial.lyrics = lyrics.value;
          }
        }
      }, 300);
    }
    var save = tagSheetButtons(ui.sheet, 'save tags', function () {
      var payload = { id: id };
      var fields = {
        artist: artist.value.trim(), title: title.value.trim(),
        album: album.value.trim(), year: year.value.trim(),
        track_number: trackNo.value.trim(), lyrics: lyrics.value,
      };
      Object.keys(fields).forEach(function (k) {
        var was = k === 'lyrics' ? initial[k] : initial[k].trim();
        if (fields[k] !== was) payload[k] = fields[k];
      });
      if (Object.keys(payload).length === 1) {
        ui.error('nothing changed.');
        return;
      }
      if (payload.year && !/^\d{4}$/.test(payload.year)) {
        ui.error('year must be four digits (or blank to clear).');
        return;
      }
      if (payload.track_number && !/^\d+$/.test(payload.track_number)) {
        ui.error('track number must be a number (or blank to clear).');
        return;
      }
      // pond 1.5.0 wants ints ('' still clears): convert before send.
      if (payload.year) payload.year = parseInt(payload.year, 10);
      if (payload.track_number) {
        payload.track_number = parseInt(payload.track_number, 10);
      }
      save.disabled = true;
      ui.error('');
      addServiceJson('/api/tags', payload).then(function (res) {
        save.disabled = false;
        if (res.body.error || res.status >= 400) {
          noteTagAuthFailure(res.status);
          ui.error(res.body.error || ('save failed (' + res.status + ')'));
          return;
        }
        applyTagEntry(id, res.body.entry || res.body);
        closeTagSheet();
        showToast('tags saved — ' + (tracks[id].artist || '') +
          ' · ' + tracks[id].title);
      }).catch(function () {
        save.disabled = false;
        ui.error('could not reach the tagging service — try again.');
      });
    });
    function validate() {
      save.disabled = !artist.value.trim() || !title.value.trim();
    }
    artist.addEventListener('input', validate);
    title.addEventListener('input', validate);
    validate();
    artist.focus();
  }

  // ---- bulk set artist/album (select mode) ------------------------------
  function openBulkTags(ids) {
    var added = ids.filter(function (id) {
      return tracks[id] && tracks[id].added;
    });
    var skipped = ids.length - added.length;
    if (!added.length) {
      showToast('no downloaded tracks selected — seed tracks have no ' +
        'editable tags.');
      return;
    }
    var ui = openTagSheet('set tags',
      'set tags on ' + added.length + ' track' +
      (added.length === 1 ? '' : 's') +
      (skipped ? ' (' + skipped + ' seed track' +
        (skipped === 1 ? '' : 's') + ' skipped)' : ''));
    var artist = tagField(ui.sheet, 'artist (blank = leave)', '');
    var album = tagField(ui.sheet, 'album (blank = leave)', '');
    var save = tagSheetButtons(ui.sheet, 'apply to ' + added.length,
      function () {
        var set = {};
        if (artist.value.trim()) set.artist = artist.value.trim();
        if (album.value.trim()) set.album = album.value.trim();
        if (!Object.keys(set).length) {
          ui.error('fill in artist and/or album first.');
          return;
        }
        save.disabled = true;
        ui.error('');
        // chunk at 100 ids: the service caps bulk batches, and a
        // partial failure should not sink the whole selection.
        var chunks = [];
        for (var i = 0; i < added.length; i += 100) {
          chunks.push(added.slice(i, i + 100));
        }
        var okCount = 0;
        var failures = [];
        var chain = Promise.resolve();
        chunks.forEach(function (chunk) {
          chain = chain.then(function () {
            return addServiceJson('/api/tags', { ids: chunk, set: set })
              .then(function (res) {
                if (res.body.error || res.status >= 400) {
                  noteTagAuthFailure(res.status);
                  chunk.forEach(function (cid) {
                    failures.push(cid + ': ' +
                      (res.body.error || ('failed (' + res.status + ')')));
                  });
                  return;
                }
                (res.body.results || []).forEach(function (r) {
                  if (r.ok) {
                    okCount += 1;
                    if (r.entry) applyTagEntry(r.id, r.entry);
                  } else {
                    failures.push(r.id + ': ' + (r.error || 'failed'));
                  }
                });
              })
              .catch(function () {
                chunk.forEach(function (cid) {
                  failures.push(cid + ': service unreachable');
                });
              });
          });
        });
        chain.then(function () {
          save.disabled = false;
          if (okCount) closeTagSheet();
          var msg = 'tags set on ' + okCount + ' of ' + added.length +
            ' tracks' + (skipped ? ' (' + skipped + ' skipped)' : '');
          if (failures.length) {
            msg += ' — failed: ' + failures.slice(0, 3).join('; ') +
              (failures.length > 3
                ? ' (+' + (failures.length - 3) + ' more)' : '');
          }
          showToast(msg);
          if (!okCount && failures.length) ui.error(msg);
        });
      });
    artist.focus();
  }

  // ---- re-run tagging (musicbrainz / acoustid) ---------------------------
  // one place owns the retag wire shape; if pond's contract moves,
  // this is the only edit. ids null = whole library.
  function retagStart(ids, force) {
    var payload = ids ? { ids: ids } : { all: true };
    if (force) payload.force = true;
    return addServiceJson('/api/retag', payload);
  }
  function retagStatus(jobId) {
    return addServiceJson('/api/retag/' + encodeURIComponent(jobId));
  }
  function openRetagConfirm(ids) {
    if (!tagsOffered()) return;
    var added = ids ? ids.filter(function (id) {
      return tracks[id] && tracks[id].added;
    }) : null;
    var skipped = ids ? ids.length - added.length : 0;
    if (ids && !added.length) {
      showToast('no downloaded tracks selected — seed tracks are not ' +
        're-tagged.');
      return;
    }
    var ui = openTagSheet('re-run tagging', 're-run tagging');
    var p = document.createElement('p');
    p.className = 'sub';
    p.textContent = ids
      ? 're-run musicbrainz/acoustid tagging on ' + added.length +
        ' track' + (added.length === 1 ? '' : 's') +
        (skipped ? ' (' + skipped + ' seed track' +
          (skipped === 1 ? '' : 's') + ' skipped)' : '') +
        '? manual edits are kept unless force is checked.'
      : 're-run musicbrainz/acoustid tagging on the whole downloaded ' +
        'library? this is a long, rate-limited pass. manual edits are ' +
        'kept unless force is checked.';
    ui.sheet.appendChild(p);
    var forceWrap = document.createElement('label');
    forceWrap.className = 'tag-force';
    var force = document.createElement('input');
    force.type = 'checkbox';
    forceWrap.appendChild(force);
    forceWrap.appendChild(document.createTextNode(
      ' force — overwrite manual edits too'));
    ui.sheet.appendChild(forceWrap);
    var save = tagSheetButtons(ui.sheet, 'start re-tagging', function () {
      save.disabled = true;
      ui.error('');
      retagStart(added, force.checked).then(function (res) {
        save.disabled = false;
        if (res.status === 409) {
          // one retag at a time pond-side: say so and get out of the
          // way instead of error-spamming retries.
          closeTagSheet();
          showToast('re-tagging already running — wait for it to finish.');
          return;
        }
        if (res.body.error || res.status >= 400 || !res.body.job_id) {
          noteTagAuthFailure(res.status);
          ui.error(res.body.error ||
            ('could not start re-tagging (' + res.status + ')'));
          return;
        }
        closeTagSheet();
        showToast('re-tagging queued (' +
          (res.body.queued != null ? res.body.queued : '?') + ' tracks)…');
        pollRetag(res.body.job_id);
      }).catch(function () {
        save.disabled = false;
        ui.error('could not reach the tagging service — try again.');
      });
    });
  }
  function pollRetag(jobId) {
    var errors = 0;
    var lastDone = -1;
    function tick() {
      retagStatus(jobId).then(function (res) {
        if (res.body.error || res.status >= 400) {
          noteTagAuthFailure(res.status);
          errors += 1;
          if (errors >= 3) {
            showToast('re-tagging status lost — ' +
              (res.body.error || res.status));
            return;
          }
          setTimeout(tick, 5000);
          return;
        }
        errors = 0;
        var s = res.body;
        if (s.state === 'done' || s.state === 'error' ||
            s.state === 'failed' || s.state === 'interrupted') {
          var msg = 're-tagging ' + s.state + ': ' + (s.changed || 0) +
            ' changed, ' + (s.skipped_manual || 0) +
            ' manual kept, ' + (s.errors || 0) + ' errors (' +
            (s.done || 0) + '/' + (s.total || 0) + ')';
          showToast(msg);
          // pull the fresh library into the registry and repaint —
          // data.json is rebuilt by the cron, so a just-retagged
          // track may still show old tags until the next rebuild;
          // the refresh at least picks up everything already built.
          refreshFullRegistry().then(refreshRowsFromRegistry);
          return;
        }
        if (s.done !== lastDone) {
          lastDone = s.done;
          showToast('re-tagging… ' + (s.done || 0) + '/' +
            (s.total || 0) + ' (' + (s.changed || 0) + ' changed)');
        }
        setTimeout(tick, 3000);
      }).catch(function () {
        errors += 1;
        if (errors >= 3) {
          showToast('re-tagging status lost — service unreachable');
          return;
        }
        setTimeout(tick, 5000);
      });
    }
    setTimeout(tick, 1500);
  }

  // ---- remix button (dec 11, 2026) ---------------------------------------
  // oz-token browsers only: the menu entry replaces the manual
  // share-to-tacitus item, and the server enforces the token
  // regardless (POST /api/player/remix). a tap mints real agent
  // work, so a small confirm sheet names the track first; the job
  // lands on the main agent, who opens a per-remix suno.remix
  // chat, uploads to suno first if needed, and proposes settings
  // — generation still waits for oz's explicit confirmation.
  var remixInFlight = false;
  function openRemixConfirm(id) {
    var t = tracks[id];
    if (!t || !ozToken()) return;
    if (t.local) {
      showToast('local files can\'t be remixed — no server audio ' +
        'to upload to suno.');
      return;
    }
    var ui = openTagSheet('remix', 'remix — ' + t.title);
    var p = document.createElement('p');
    p.className = 'sub';
    p.textContent = 'remix "' + t.title + '" by ' + (t.artist || '?') +
      '? sends to a new suno.remix chat — tacitus uploads it to ' +
      'suno first if needed, then proposes settings. nothing ' +
      'generates without your confirmation.';
    ui.sheet.appendChild(p);
    var send = tagSheetButtons(ui.sheet, 'send remix request', function () {
      if (remixInFlight) return;
      remixInFlight = true;
      send.disabled = true;
      ui.error('');
      fetch('/api/player/remix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oztoken: ozToken(), track_id: id }),
      }).then(function (r) {
        return r.json().catch(function () { return {}; })
          .then(function (d) { return { status: r.status, body: d }; });
      }).then(function (res) {
        remixInFlight = false;
        send.disabled = false;
        if (res.status === 200 && res.body.ok) {
          closeTagSheet();
          showToast('remix requested — watch for the suno.remix chat' +
            (res.body.job_id
              ? ' (job ' + String(res.body.job_id).slice(0, 8) + ')'
              : ''));
          return;
        }
        if (res.status === 429) {
          closeTagSheet();
          showToast('remix already requested recently for this track.');
          return;
        }
        if (res.status === 503) {
          ui.error('remix is not configured yet — try again later.');
          return;
        }
        ui.error(res.body.error ||
          ('remix request failed (' + res.status + ')'));
      }).catch(function () {
        remixInFlight = false;
        send.disabled = false;
        ui.error('could not reach the player api — try again.');
      });
    });
  }

  // ---- multi-select --------------------------------------------------------
  function orderedSelection() {
    return order.filter(function (id) { return selected[id]; });
  }
  function updateSelbar() {
    var n = orderedSelection().length;
    if (selCount) selCount.textContent = n + (n === 1 ? ' selected' : ' selected');
  }
  function toggleSelect(id) {
    var t = tracks[id];
    var li = t && t.link.closest('li');
    if (selected[id]) {
      delete selected[id];
      if (li) li.classList.remove('selected');
    } else {
      selected[id] = true;
      if (li) li.classList.add('selected');
    }
    updateSelbar();
  }
  function enterSelect(id) {
    selecting = true;
    document.body.classList.add('selecting');
    if (selToggle) selToggle.setAttribute('aria-pressed', 'true');
    if (selbar) selbar.hidden = false;
    if (id) toggleSelect(id);
    else updateSelbar();
  }
  function exitSelect() {
    selecting = false;
    selected = {};
    document.body.classList.remove('selecting');
    if (selToggle) selToggle.setAttribute('aria-pressed', 'false');
    document.querySelectorAll('li.selected').forEach(function (li) {
      li.classList.remove('selected');
    });
    if (selbar) selbar.hidden = true;
  }

  // ---- shared list pager (oz dec 22, 2026) -------------------------------
  // one pager for every list that can grow unbounded: index section
  // track lists, artist rows (a list of lists), expanded artist
  // tracks, /files/, /artists/, /albums/, artist/album pages, the
  // playlist list, the playlist viewer (share page + tracks
  // expander), offline/local lists, and search results on all of
  // those. replaces the old lazy reveal.
  // pure math in assets/list-pager.js; this owns the dom.
  //
  // the static html still ships every row (no-js rule); only the
  // current page renders (the rest are display:none via .pg-hidden),
  // so layout/scroll stay small on huge lists. paged-out rows stay
  // in the dom because the registry, queue, filter and sort all key
  // off row elements, and rowInContext() keeps them queue-eligible:
  // tapping a track queues the whole view, not just the page.
  // a list at or under one page gets no pager chrome at all.
  // the queue sheet deliberately does not page: playback order in an
  // overlay, current position is the point. neither does the
  // add-to-playlist chooser (a modal pick-one list).
  var PAGER_SELECTOR = 'ul.tracks, ul.artist-rows, ul.artist-list, ' +
    'ul.album-list, #playlist-list';
  var pagerPageSize = window.ListPager
    ? ListPager.pageSizeForWidth(window.innerWidth || 0) : 40;
  function ulRows(ul) {
    return Array.prototype.filter.call(ul.children, function (el) {
      return el.tagName === 'LI';
    });
  }
  function rowMatchesQuery(li, q) {
    if (!q) return true;
    var title = li.getAttribute('data-title');
    if (title && title.indexOf(q) > -1) return true;
    var tracksAttr = li.getAttribute('data-tracks');
    if (tracksAttr && tracksAttr.indexOf(q) > -1) return true;
    // rows from older cached html may carry no search key; their
    // visible text is the fallback.
    if (!title && !tracksAttr) {
      return (li.textContent || '').toLowerCase().indexOf(q) > -1;
    }
    return false;
  }
  // stable per-list key for view-state persistence (back navigation
  // lands on the page you left). id first, then the owning group /
  // playlist / artist row, then class+position as a last resort.
  function pagerKey(ul) {
    if (ul.dataset.pgKey) return ul.dataset.pgKey;
    var key;
    if (ul.id) key = '#' + ul.id;
    else {
      var plLi = ul.closest('li[data-pl-id]');
      var artistLi = ul.closest('li.artist-row');
      var sec = ul.closest('details.group[data-group]');
      if (plLi) key = 'pl:' + plLi.getAttribute('data-pl-id');
      else if (artistLi) {
        key = 'artist:' + (artistLi.getAttribute('data-source') || '') +
          ':' + (artistLi.getAttribute('data-slug') || '');
      } else if (sec) {
        key = 'group:' + sec.getAttribute('data-group') + ':' +
          (ul.className || 'ul');
      } else {
        var all = document.querySelectorAll(PAGER_SELECTOR);
        key = 'list:' + (ul.className || 'ul') + ':' +
          Array.prototype.indexOf.call(all, ul);
      }
    }
    ul.dataset.pgKey = key;
    return key;
  }
  function savedPagerPage(ul) {
    // viewState is declared with the view-state code below; on the
    // first pass it is still undefined and restoreViewState()
    // re-applies paging once it loads (same tick, before paint).
    if (typeof viewState !== 'object' || !viewState) return 0;
    var st = viewState[window.location.pathname];
    var page = st && st.pages ? st.pages[pagerKey(ul)] : 0;
    return typeof page === 'number' && page > 0 ? page : 0;
  }
  function pagerBar(ul) {
    if (ul._pagerBar && ul._pagerBar.parentNode) return ul._pagerBar;
    var bar = document.createElement('div');
    bar.className = 'list-pager';
    bar.setAttribute('aria-label', 'list pages');
    [['first', '«', 'first page'], ['prev', '‹', 'previous page'],
     ['next', '›', 'next page'], ['last', '»', 'last page']]
      .forEach(function (spec, i) {
        if (i === 2) {
          var label = document.createElement('span');
          label.className = 'pager-label';
          label.setAttribute('aria-live', 'polite');
          bar.appendChild(label);
        }
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pager-btn';
        btn.setAttribute('data-pager-action', spec[0]);
        btn.setAttribute('aria-label', spec[2]);
        btn.textContent = spec[1];
        btn.addEventListener('click', function () {
          var total = Number(ul.dataset.pgTotal) || 0;
          var pages = window.ListPager
            ? ListPager.pageCount(total, pagerPageSize) : 1;
          var page = Number(ul.dataset.pgPage) || 0;
          if (spec[0] === 'first') page = 0;
          else if (spec[0] === 'prev') page -= 1;
          else if (spec[0] === 'next') page += 1;
          else page = pages - 1;
          applyPaging(ul, { page: page, scroll: true, user: true });
        });
        bar.appendChild(btn);
      });
    if (ul.parentNode) ul.parentNode.insertBefore(bar, ul.nextSibling);
    ul._pagerBar = bar;
    return bar;
  }
  // page one list. opts: {page} explicit, {resetPage} back to the
  // page containing the first row/match, {scroll} bring the list top
  // into view if it is above the viewport, {user} a pager-button
  // press (persisted to view state; search pages are not, so
  // clearing a query returns to the browse page you left).
  function applyPaging(ul, opts) {
    if (!ul || !window.ListPager) return;
    opts = opts || {};
    var q = currentQuery();
    var rows = ulRows(ul);
    var matches = [];
    rows.forEach(function (li) {
      var show = rowMatchesQuery(li, q);
      li.style.display = show ? '' : 'none';
      if (show) matches.push(li);
      else li.classList.remove('pg-hidden');
      li.classList.remove('pg-match');
    });
    // search lands on the page containing the first match, and the
    // match is marked with a glyph + outline, never color alone.
    if (q && matches.length) matches[0].classList.add('pg-match');
    var total = matches.length;
    ul.dataset.pgTotal = String(total);
    if (!ListPager.shouldPage(total, pagerPageSize)) {
      matches.forEach(function (li) { li.classList.remove('pg-hidden'); });
      ul.dataset.pgPage = '0';
      if (ul._pagerBar && ul._pagerBar.parentNode) {
        ul._pagerBar.parentNode.removeChild(ul._pagerBar);
      }
      ul._pagerBar = null;
      return;
    }
    var page;
    if (typeof opts.page === 'number') page = opts.page;
    else if (opts.resetPage) page = 0;
    else if (ul.dataset.pgPage !== undefined && !opts.fromSaved) {
      page = Number(ul.dataset.pgPage) || 0;
    } else page = savedPagerPage(ul);
    var win = ListPager.windowFor(page, total, pagerPageSize);
    ul.dataset.pgPage = String(win.page);
    matches.forEach(function (li, i) {
      if (i >= win.start && i < win.end) li.classList.remove('pg-hidden');
      else li.classList.add('pg-hidden');
    });
    var bar = pagerBar(ul);
    var label = bar.querySelector('.pager-label');
    if (label) {
      label.textContent = 'page ' + (win.page + 1) + ' of ' + win.pages +
        ' · ' + (win.start + 1) + '–' + win.end + ' of ' + total +
        (q ? ' matches' : '');
    }
    bar.querySelectorAll('.pager-btn').forEach(function (btn) {
      var action = btn.getAttribute('data-pager-action');
      btn.disabled = (action === 'first' || action === 'prev')
        ? win.page <= 0 : win.page >= win.pages - 1;
    });
    if (opts.user && !q && typeof saveViewState === 'function' &&
        typeof viewState === 'object' && viewState) {
      saveViewState();
    }
    if (opts.scroll) {
      var rect = ul.getBoundingClientRect();
      if (rect.top < 0 && ul.scrollIntoView) {
        ul.scrollIntoView({ block: 'start' });
      }
    }
  }
  function clearPaging(ul) {
    if (!ul) return;
    ulRows(ul).forEach(function (li) {
      li.classList.remove('pg-hidden');
      li.classList.remove('pg-match');
      li.style.display = '';
    });
    if (ul._pagerBar && ul._pagerBar.parentNode) {
      ul._pagerBar.parentNode.removeChild(ul._pagerBar);
    }
    ul._pagerBar = null;
    delete ul.dataset.pgPage;
    delete ul.dataset.pgTotal;
  }
  // offline.js renders its lists after this script runs; it calls
  // back through here so those lists page like every other list.
  window.__playerApplyPaging = applyPaging;
  // crossing the desktop breakpoint changes the page size; re-page
  // every list keeping its first visible row on screen.
  var pagerResizeTimer = null;
  window.addEventListener('resize', function () {
    if (!window.ListPager) return;
    var next = ListPager.pageSizeForWidth(window.innerWidth || 0);
    if (next === pagerPageSize) return;
    var prev = pagerPageSize;
    pagerPageSize = next;
    if (pagerResizeTimer) clearTimeout(pagerResizeTimer);
    pagerResizeTimer = setTimeout(function () {
      document.querySelectorAll(PAGER_SELECTOR).forEach(function (ul) {
        if (ul.dataset.pgPage === undefined) return;
        var first = (Number(ul.dataset.pgPage) || 0) * prev;
        applyPaging(ul, {
          page: ListPager.pageForIndex(first, pagerPageSize),
        });
      });
    }, 150);
  });

  // ---- filter (moved here from the inline script, so artist pages get it) --
  function currentQuery() {
    return filterInput ? filterInput.value.trim().toLowerCase() : '';
  }
  // clearing the query restores the group open states from the
  // snapshot taken when the query started — the row pass below
  // would otherwise close every group on clear, which is not the
  // user's prior state. the snapshot is per page: after a
  // navigation the view-state restore owns the open states instead.
  var filterPrevQ = '';
  var filterGroupSnapshot = null; // {path, groups:{data-group:bool}}
  function applyFilter() {
    var q = currentQuery();
    if (q && !filterPrevQ) {
      filterGroupSnapshot = { path: window.location.pathname, groups: {} };
      document.querySelectorAll('details.group[data-group]').forEach(function (sec) {
        filterGroupSnapshot.groups[sec.getAttribute('data-group')] = !!sec.open;
      });
    }
    if (!q) {
      // query cleared: collapse any rows the filter expanded, and
      // forget per-query "the user collapsed this" marks.
      document.querySelectorAll('ul.artist-rows li.artist-row[data-filter-expanded]').forEach(function (li) {
        expandArtistRow(li, { fromFilter: true });
      });
      document.querySelectorAll('ul.artist-rows li.artist-row[data-filter-collapsed]').forEach(function (li) {
        delete li.dataset.filterCollapsed;
      });
    } else {
      // expand artist rows whose TRACKS match (data-tracks), so the
      // matching track rows exist to be filtered — a track title has
      // to find the track itself, not just its artist's row.
      // artist-name-only matches show the row as before, without
      // expanding. expansions are async (one shared registry fetch);
      // the rows get filtered again once they land (see the .then()
      // in expandArtistRow).
      document.querySelectorAll('ul.artist-rows li.artist-row').forEach(function (li) {
        if ((li.getAttribute('data-tracks') || '').indexOf(q) === -1) return;
        if (li.querySelector(':scope > ul.artist-tracks')) return;
        if (li.dataset.filterCollapsed === q) return;
        expandArtistRow(li, { fromFilter: true });
      });
    }
    filterPrevQ = q;
    applyFilterRows();
  }
  function applyFilterRows() {
    var q = currentQuery();
    // every pager list filters the same way: non-matches hide, the
    // pager pages the match set, and a query lands on the page
    // containing the first match (applyPaging marks it). clearing
    // the query re-pages the full list at the saved browse page.
    document.querySelectorAll(PAGER_SELECTOR).forEach(function (ul) {
      var hit = ulRows(ul).some(function (li) {
        return rowMatchesQuery(li, q);
      });
      // a nested list (expanded artist tracks) never drives its
      // section's open/display state — the parent artist-rows list
      // does, by artist name or any of the artist's track titles.
      var sec = ul.closest('li.artist-row')
        ? null : ul.closest('details.group');
      if (sec) {
        sec.style.display = hit ? '' : 'none';
        if (q) sec.open = hit;
      }
      var wrap = ul.closest('#sc-artists, #yt-artists');
      if (wrap && !ul.closest('li.artist-row')) {
        wrap.style.display = (!q || hit) ? '' : 'none';
      }
      if (ul.id === 'playlist-list' && plSec) {
        plSec.style.display = (!q || hit) ? '' : 'none';
      }
      applyPaging(ul, q ? { resetPage: true } : { fromSaved: true });
    });
    // clearing the query restores the group open states from the
    // snapshot taken when the query started (above) — the row pass
    // would otherwise close every group on clear.
    if (!q && filterGroupSnapshot && filterGroupSnapshot.path === window.location.pathname) {
      document.querySelectorAll('details.group[data-group]').forEach(function (sec) {
        var g = sec.getAttribute('data-group');
        if (Object.prototype.hasOwnProperty.call(filterGroupSnapshot.groups, g)) sec.open = filterGroupSnapshot.groups[g];
      });
    }
  }
  // the filter listener is attached by refreshPageEls (controls section
  // below, and again after every content swap) — one place owns it, so
  // a swapped-in filter node gets wired and the shell node never gets
  // a second listener.

  // ---- wire up the list (delegated: one listener per list, not per row) -----
  // a named function, not just a forEach: rows rendered after load
  // (playlist track expanders) get the same wiring by calling
  // wireTrackList on their ul.
  function wireTrackList(ul) {
    if (ul.dataset.wired) return;
    ul.dataset.wired = '1';
    var lp = { timer: null, id: null, x: 0, y: 0, sx: 0, sy: 0 };
    function cancelLp() {
      if (lp.timer) { clearTimeout(lp.timer); lp.timer = null; }
    }
    ul.addEventListener('click', function (ev) {
      if (lpFired) {
        // the click that follows a long-press — swallow it, don't play.
        lpFired = false;
        ev.stopPropagation();
        return;
      }
      var li = ev.target.closest('li');
      if (!li) return;
      var a = li.querySelector('a.t');
      if (!a) return;
      var id = a.getAttribute('data-id');
      if (!id) return;
      if (ev.defaultPrevented || ev.button !== 0 || ev.shiftKey || ev.altKey) return;
      // ctrl/cmd-click does the other queue action instead of opening
      // the track page; shift/alt/middle click still open the page.
      var alt = ev.metaKey || ev.ctrlKey;
      ev.preventDefault();
      if (selecting) { toggleSelect(id); return; }
      handleTap(id, alt);
    });
    ul.addEventListener('pointerdown', function (ev) {
      if (selecting) return;
      if (ev.pointerType !== 'touch' && ev.pointerType !== 'pen') return;
      var li = ev.target.closest('li');
      if (!li) return;
      var a = li.querySelector('a.t');
      if (!a) return;
      lp.id = a.getAttribute('data-id');
      lp.sx = ev.clientX; lp.sy = ev.clientY;
      lp.timer = setTimeout(function () {
        lp.timer = null;
        lpFired = true;
        openCtx(lp.id, ev.clientX, ev.clientY);
      }, 500);
    });
    ul.addEventListener('pointerup', cancelLp);
    ul.addEventListener('pointercancel', cancelLp);
    ul.addEventListener('pointermove', function (ev) {
      if (lp.timer && (Math.abs(ev.clientX - lp.sx) > 12 || Math.abs(ev.clientY - lp.sy) > 12)) cancelLp();
    });
    ul.addEventListener('contextmenu', function (ev) {
      // right-click (desktop) opens the same menu as a long-press.
      ev.preventDefault();
      if (selecting) return;
      var li = ev.target.closest('li');
      if (!li) return;
      var a = li.querySelector('a.t');
      if (!a) return;
      openCtx(a.getAttribute('data-id'), ev.clientX, ev.clientY);
    });
  }
  document.querySelectorAll('ul.tracks').forEach(wireTrackList);
  window.__playerWireTrackList = wireTrackList;

  // (+ button on each row lives in registerRow above, so rows added
  // after load get one too.)

  // ---- group open/close: page the list when it opens -----------------------
  // a named function so swapped-in groups get the same wiring (afterSwap).
  function wireGroups() {
    document.querySelectorAll('details.group').forEach(function (sec) {
      if (sec.dataset.pgWired) return;
      sec.dataset.pgWired = '1';
      sec.addEventListener('toggle', function () {
        if (sec.open) {
          sec.querySelectorAll(PAGER_SELECTOR).forEach(function (ul) {
            if (!ul.closest('li.artist-row')) applyPaging(ul);
          });
        }
        saveViewState();
      });
    });
  }
  wireGroups();
  // every pager list pages at load (grouped ones too — the bar
  // waits inside the closed group) and again after a content swap.
  function pageAllLists() {
    document.querySelectorAll(PAGER_SELECTOR).forEach(function (ul) {
      applyPaging(ul);
    });
  }
  pageAllLists();

  // ---- expandable artist rows (home page) + view state ------------
  // artist rows on the index (ul.artist-rows) link to the artist page
  // — and also expand inline: the chevron (added by wireArtistRows,
  // so no-js clients never see a dead button) shows that artist's
  // tracks under the row, from the full registry (ensureFullRegistry —
  // its /data.json fetch is shared with the lyrics preload, so one
  // fetch per session). the tracks render with
  // playlistTrackRow, exactly like build-time rows, so tap-to-play,
  // long-press, the + button and paging all behave the same. the name
  // itself still goes to the artist page; only the chevron expands.
  // the expanded list is scoped to the row's section (a soundcloud
  // row shows that artist's soundcloud tracks, a youtube row their
  // youtube tracks) — the artist page still shows everything.
  // view state: which groups are open, which artist rows are
  // expanded, and the scroll position, per pathname — in memory in
  // this shell, plus sessionStorage so a refresh keeps it. groups
  // stay collapsed by default; the restore only reopens what the user
  // opened, it never opens anything on its own. saved on every toggle
  // / expand and on leaving the page; restored after every content
  // swap and on load.
  var VIEW_KEY = 'player:viewState';
  var viewState = {};
  try {
    var storedView = window.sessionStorage.getItem(VIEW_KEY);
    if (storedView) viewState = JSON.parse(storedView) || {};
  } catch (e) { viewState = {}; }
  var lastSpaPath = window.location.pathname;
  function artistRowKey(li) {
    var sec = li.closest ? li.closest('details.group') : null;
    var group = sec ? (sec.getAttribute('data-group') || '') : '';
    return group + ':' + (li.getAttribute('data-slug') || '');
  }
  function saveViewState(path) {
    path = path || window.location.pathname;
    var st = viewState[path] || (viewState[path] = { groups: [], artists: [], scroll: 0 });
    st.groups = [];
    document.querySelectorAll('details.group[data-group]').forEach(function (sec) {
      if (sec.open) st.groups.push(sec.getAttribute('data-group'));
    });
    st.artists = [];
    document.querySelectorAll('ul.artist-rows li.artist-row').forEach(function (li) {
      var btn = li.querySelector('.artist-expand');
      if (btn && btn.getAttribute('aria-expanded') === 'true' && !li.dataset.filterExpanded) st.artists.push(artistRowKey(li));
    });
    // pager pages, per list — back navigation lands on the page
    // you left. search pages never persist (clearing a query
    // returns to the browse page), and lists not in the dom right
    // now (an unloaded playlist expander) keep their saved page.
    if (!currentQuery()) {
      st.pages = st.pages || {};
      document.querySelectorAll(PAGER_SELECTOR).forEach(function (ul) {
        if (ul.dataset.pgPage === undefined) return;
        st.pages[pagerKey(ul)] = Number(ul.dataset.pgPage) || 0;
      });
    }
    st.scroll = window.scrollY || 0;
    try { window.sessionStorage.setItem(VIEW_KEY, JSON.stringify(viewState)); } catch (e) { /* private mode */ }
  }
  function reorderRegistry() {
    // keep `order` in document order so queue building (playFromList
    // -> visibleIds) follows the page, not registration history:
    // expanded artist tracks register after load and would otherwise
    // sort after every seed track regardless of where they sit.
    var seen = {};
    var next = [];
    document.querySelectorAll('a.t').forEach(function (a) {
      var id = a.getAttribute('data-id');
      if (id && tracks[id] && !seen[id]) { seen[id] = true; next.push(id); }
    });
    // registry-only ids (detached preload anchors with no row on this
    // page) stay at the end in their existing order — visibleIds()
    // only counts connected rows, so they never enter a queue.
    order.forEach(function (id) { if (!seen[id]) next.push(id); });
    order.length = 0;
    Array.prototype.push.apply(order, next);
  }
  function wireArtistRows() {
    document.querySelectorAll('ul.artist-rows li.artist-row').forEach(function (li) {
      if (li.dataset.expandWired) return;
      li.dataset.expandWired = '1';
      var a = li.querySelector(':scope > a');
      if (!a) return;
      var head = document.createElement('div');
      head.className = 'artist-row-head';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'artist-expand';
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', 'show tracks by ' + (li.getAttribute('data-artist') || 'this artist'));
      btn.textContent = '▸';
      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        expandArtistRow(li);
      });
      li.insertBefore(head, a);
      head.appendChild(btn);
      head.appendChild(a);
    });
  }
  function expandArtistRow(li, opts) {
    opts = opts || {};
    var btn = li.querySelector('.artist-expand');
    var artist = li.getAttribute('data-artist') || '';
    var source = li.getAttribute('data-source') || '';
    var existing = li.querySelector(':scope > ul.artist-tracks');
    if (existing) {
      // collapse: drop the rendered tracks (the registry keeps the
      // metadata; re-expanding re-renders from it).
      existing.parentNode.removeChild(existing);
      if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.textContent = '▸';
        btn.setAttribute('aria-label', 'show tracks by ' + artist);
      }
      li.classList.remove('artist-open');
      // a row the filter expanded stops being a filter expansion
      // when it closes; a row the user closed by hand while a query
      // is active stays closed for that query — the filter won't
      // pop it back open until the query changes.
      delete li.dataset.filterExpanded;
      if (!opts.fromFilter && currentQuery()) li.dataset.filterCollapsed = currentQuery();
      saveViewState();
      return Promise.resolve();
    }
    var ul = document.createElement('ul');
    ul.className = 'tracks artist-tracks';
    var loading = document.createElement('li');
    loading.innerHTML = '<span class="sub">loading…</span>';
    ul.appendChild(loading);
    li.appendChild(ul);
    if (btn) {
      btn.setAttribute('aria-expanded', 'true');
      btn.textContent = '▾';
      btn.setAttribute('aria-label', 'hide tracks by ' + artist);
    }
    li.classList.add('artist-open');
    // filter-driven expansions are not the user's view state: they
    // are never saved (saveViewState skips them) and clearing the
    // query collapses exactly these rows again.
    if (opts.fromFilter) li.dataset.filterExpanded = '1';
    saveViewState();
    return ensureFullRegistry().then(function () {
      // the row may have been collapsed or left while loading.
      if (!ul.isConnected) return;
      var ids = order.filter(function (id) {
        var t = tracks[id];
        return t && t.artist === artist && t.source === source;
      });
      if (!ids.length) {
        // html/data skew (see refreshFullRegistry): the page may be
        // newer than the sw-cached registry. one fresh fetch + retry
        // before declaring the group empty.
        return refreshFullRegistry().then(function () {
          if (!ul.isConnected) return;
          renderArtistTracks(order.filter(function (id) {
            var t = tracks[id];
            return t && t.artist === artist && t.source === source;
          }));
        });
      }
      renderArtistTracks(ids);
    }).catch(function () {
      if (!ul.isConnected) return;
      ul.innerHTML = '<li><span class="sub">couldn’t load these tracks.</span></li>';
    });
    function renderArtistTracks(ids) {
      ul.innerHTML = '';
      if (!ids.length) {
        ul.innerHTML = '<li><span class="sub">no tracks here.</span></li>';
        return;
      }
      ids.forEach(function (id) {
        ul.appendChild(playlistTrackRow(tracks[id]));
      });
      window.__playerRegisterRows(ul);
      wireTrackList(ul);
      reorderRegistry();
      applyPaging(ul);
      if (sortPref.field !== 'none') applyLibrarySort();
      markPlayingRow();
      // a query may be active (filter-driven expansion, or the user
      // expanding by hand mid-search): filter the rows that just
      // landed, instead of showing them unfiltered until the next
      // keystroke. skipped with no query, so view-state restore
      // (which expands saved artists) is untouched.
      if (currentQuery()) applyFilterRows();
    }
  }
  function restoreViewState(scrollTopIfEmpty) {
    var path = window.location.pathname;
    var st = viewState[path];
    if (!st) {
      if (scrollTopIfEmpty && window.scrollTo) window.scrollTo(0, 0);
      return;
    }
    var noScroll = window.location.hash === '#queue';
    (st.groups || []).forEach(function (g) {
      var sec = document.querySelector('details.group[data-group="' + g + '"]');
      if (sec) sec.open = true;
    });
    // pager pages saved for this path (the first pageAllLists pass
    // ran before viewState loaded on a direct load).
    document.querySelectorAll(PAGER_SELECTOR).forEach(function (ul) {
      applyPaging(ul, { fromSaved: true });
    });
    var userMoved = false;
    function onUserScroll() { userMoved = true; }
    window.addEventListener('wheel', onUserScroll, { passive: true });
    window.addEventListener('touchmove', onUserScroll, { passive: true });
    // land close right away (the groups are open now, so the heights
    // are nearly right), then refine once the artist tracks load.
    if (!noScroll && typeof st.scroll === 'number' && st.scroll > 0 && window.scrollTo) window.scrollTo(0, st.scroll);
    var jobs = (st.artists || []).map(function (key) {
      var parts = key.split(':');
      var sec = document.querySelector('details.group[data-group="' + parts[0] + '"]');
      var li = sec ? sec.querySelector('li.artist-row[data-slug="' + parts[1] + '"]') : null;
      if (!li || li.querySelector(':scope > ul.artist-tracks')) return null;
      return expandArtistRow(li);
    }).filter(Boolean);
    var done = jobs.length ? Promise.all(jobs) : Promise.resolve();
    done.then(function () {
      window.removeEventListener('wheel', onUserScroll);
      window.removeEventListener('touchmove', onUserScroll);
      if (!userMoved && !noScroll && typeof st.scroll === 'number' && st.scroll > 0 && window.scrollTo) window.scrollTo(0, st.scroll);
    });
  }

  // ---- audio events --------------------------------------------------------
  // wired per deck; the guard makes only the ACTIVE deck drive ui,
  // accounting and queue advance. the outgoing deck's pause/ended
  // during a fade are ignored.
  function wireAudioEvents(el) {
    el.addEventListener('loadedmetadata', function () {
      if (el !== audio) return; // outgoing deck: ignore
      if (audio.duration && isFinite(audio.duration)) {
        if (fsSeek) fsSeek.max = audio.duration;
        if (fsTotal) fsTotal.textContent = fmt(audio.duration);
      }
    });
    el.addEventListener('timeupdate', function () {
      if (el !== audio) return; // outgoing deck: ignore
      if (!audio.paused) {
        if (lastTime !== null) {
          var d = audio.currentTime - lastTime;
          // timeupdate fires ~4x a second; anything bigger is a seek or a
          // throttled timer, not listened time.
          if (d >= 0 && d <= 1.5) listened += d;
        }
        lastTime = audio.currentTime;
      }
      if (!fsScrubbing && fsSeek) fsSeek.value = audio.currentTime;
      if (fsElapsed) fsElapsed.textContent = fmt(audio.currentTime);
      maybeLogPlay();
      // natural-end crossfade: start the fade one fade-length
      // before the track ends. needs a next track (or repeat-all),
      // a known duration comfortably longer than the fade (short
      // tracks hard-cut rather than fade from their first seconds),
      // and fires once per queue position.
      var xf = xfadeSettings();
      if (xf.on && !fading && repeatMode !== 'one' && currentId
          && audio.duration && isFinite(audio.duration)
          && audio.duration > xf.secs * 1.5
          && (queuePos + 1 < queue.length
            || (repeatMode === 'all' && queue.length > 1))) {
        var remaining = audio.duration - audio.currentTime;
        var key = queuePos + ':' + currentId;
        if (remaining <= xf.secs && remaining > 0.2
            && xfadeFiredKey !== key) {
          xfadeFiredKey = key;
          playNext();
        }
      }
    });
    el.addEventListener('play', function () {
      if (el !== audio) return; // outgoing deck: ignore
      lastTime = audio.currentTime;
      setButtons('playing');
      setPlaybackState();
      startNowHeartbeat();
      postNowPlaying(false);
      postLaPlayaState();
      if (vizOn) {
        var va = ensureVizAudio();
        if (va && va.ctx.state === 'suspended') va.ctx.resume().catch(function () {});
        if (vizLoaded) vizPost({ type: '343-viz', cmd: 'resume' });
        vizStartLoop();
      }
    });
    el.addEventListener('pause', function () {
      if (el !== audio) return; // outgoing deck: ignore
      lastTime = null;
      setButtons('paused');
      setPlaybackState();
      postListen(false);
      stopNowHeartbeat();
      postNowPlaying(false);
      postLaPlayaState();
      // stream mode: radioToggle pauses the direct deck on its
      // way to starting the stream — that pause must not kill
      // the viz loop the stream is about to feed.
      if (vizOn && !radioPlaying) {
        vizStopLoop();
        vizPost({ type: '343-viz', cmd: 'pause' });
      }
    });
    el.addEventListener('ended', function () {
      if (el !== audio) return; // outgoing deck: ignore
      finishTrack();
      if (repeatMode === 'one') {
        loadTrack(currentId, true);
        return;
      }
      playNext();
    });
    el.addEventListener('error', function () {
      if (el !== audio) return; // outgoing deck: ignore
      // unplayable file (404 etc.) — skip ahead instead of stalling.
      if (audio.error && queuePos >= 0 && queuePos + 1 < queue.length) playNext();
    });
  }
  wireAudioEvents(audio);

  // ---- controls --------------------------------------------------------------
  if (fsSeek) {
    fsSeek.addEventListener('input', function () {
      fsScrubbing = true;
      audio.currentTime = parseFloat(fsSeek.value) || 0;
      lastTime = audio.currentTime;
      if (fsElapsed) fsElapsed.textContent = fmt(audio.currentTime);
    });
    fsSeek.addEventListener('change', function () { fsScrubbing = false; });
  }
  if (nbPlay) nbPlay.addEventListener('click', toggle);
  if (nbPrev) nbPrev.addEventListener('click', playPrev);
  if (nbNext) nbNext.addEventListener('click', playNext);
  if (fsPlay) fsPlay.addEventListener('click', toggle);
  if (fsPrev) fsPrev.addEventListener('click', playPrev);
  if (fsNext) fsNext.addEventListener('click', playNext);
  if (fsShuffle) fsShuffle.addEventListener('click', toggleShuffle);
  if (fsRepeat) fsRepeat.addEventListener('click', cycleRepeat);
  if (fsShare) fsShare.addEventListener('click', function () { if (currentId) shareTrack(currentId); });
  if (fsRemix) fsRemix.addEventListener('click', function () { if (currentId) openRemixConfirm(currentId); });
  if (fsCopy) fsCopy.addEventListener('click', function () { if (currentId) openShareSheet(currentId); });
  if (fsDownload) fsDownload.addEventListener('click', function () {
    if (!currentId || !window.PlayerOffline) return;
    var t = tracks[currentId];
    if (!t || t.local) return;
    if (window.PlayerOffline.isDownloaded(currentId)) {
      window.PlayerOffline.removeDownload(currentId).then(function () {
        showToast('removed the offline copy of "' + t.title + '"');
        renderFS();
      });
    } else {
      downloadTracks([currentId]);
      // label flips when the download lands (changed event below)
    }
  });
  document.addEventListener('laplaya-offline-changed', function () {
    renderFS();
  });
  if (fsQueueBtn) fsQueueBtn.addEventListener('click', openSheet);
  if (qsClose) qsClose.addEventListener('click', closeSheet);
  if (qsBackdrop) qsBackdrop.addEventListener('click', closeSheet);
  if (qsOpenPlayer) qsOpenPlayer.addEventListener('click', function () {
    closeSheet();
    openFS();
  });
  if (qsList) qsList.addEventListener('click', function (ev) {
    // whole-row tap target, like the track lists: jump to that queue spot.
    var a = ev.target.closest('a.t');
    if (!a) return;
    ev.preventDefault();
    var idx = parseInt(a.getAttribute('data-qidx') || '-1', 10);
    if (idx < 0 || idx >= queue.length) return;
    // shift/ctrl/cmd-click: multi-select queue tracks (oz dec
    // 17). ctrl/cmd toggles one, shift selects the range from
    // the anchor. Delete removes the selection.
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
      if (ev.shiftKey && queueSelectAnchor >= 0) {
        var lo = Math.min(queueSelectAnchor, idx);
        var hi = Math.max(queueSelectAnchor, idx);
        for (var qi = lo; qi <= hi; qi++) {
          queueSelected[qi + ':' + queue[qi]] = true;
        }
      } else {
        var key = idx + ':' + queue[idx];
        if (queueSelected[key]) delete queueSelected[key];
        else queueSelected[key] = true;
        queueSelectAnchor = idx;
      }
      renderQueueSheet();
      return;
    }
    queueSelected = {};
    queueSelectAnchor = idx;
    // double-clicking the currently playing queue track resumes
    // it — no restart, no queue mutation (oz dec 17)
    if (idx === queuePos) { resumeCurrent(); return; }
    if (stationControl()) {
      // queue-play jump: station switches (announce+crossfade)
      // and adopts the local queue at the target index; local
      // queuePos moves when the mirror sees the completed switch.
      radioSendIntent('play-track',
        { targetId: queue[idx], targetIdx: idx });
      return;
    }
    queuePos = idx;
    loadTrack(queue[idx], true);
  });
  if (qsClear) qsClear.addEventListener('click', function () {
    // clear upcoming: current track (and history) stay, tail goes.
    // stream mode sends the explicit short queue_tracks so the
    // station tail clears too (distinct from absent fields).
    queue = queuePos >= 0 ? queue.slice(0, queuePos + 1) : [];
    baseQueue = null;
    shuffleOn = false;
    renderQueueSheet();
    updateNbQpos();
    renderFS();
    if (stationControl()) {
      radioSendIntent('queue-sync',
        { silent: true, explicitQueue: true });
    }
    showToast('queue cleared');
  });
  if (qsList) qsList.addEventListener('contextmenu', function (ev) {
    // right-click inside a multi-selection keeps it; elsewhere
    // selects just that row (deck parity). menu: remove selected.
    var a = ev.target.closest('a.t');
    if (!a) return;
    ev.preventDefault();
    var idx = parseInt(a.getAttribute('data-qidx') || '-1', 10);
    if (idx < 0 || idx >= queue.length) return;
    if (!queueSelected[idx + ':' + queue[idx]]) {
      queueSelected = {};
      queueSelected[idx + ':' + queue[idx]] = true;
      queueSelectAnchor = idx;
      renderQueueSheet();
    }
    openQueueCtx(ev.clientX, ev.clientY);
  });
  if (navQueue) navQueue.addEventListener('click', function (ev) {
    // in place on player pages (no navigation — playback keeps going);
    // on other pages the href takes you to /#queue and the hash check
    // below opens the sheet on load.
    ev.preventDefault();
    closeMenus();
    openSheet();
  });
  if (fsClose) fsClose.addEventListener('click', closeFS);
  // tapping the mini player (the art / title / artist area — anything
  // that isn't a control button) opens the full-screen player. the
  // queue lives in the full-screen player only: the q button there
  // opens the sheet. there is no queue button on the mini player and
  // no tap-destination setting — full-screen is the destination.
  if (nowbar) nowbar.addEventListener('click', function (ev) {
    if (ev.target.closest('button, input, a')) return;
    if (!currentId) return;
    openFS();
  });
  // ---- page elements that live inside #spa-content -------------------
  // the playlists section, the create button and the filter input are
  // re-created on every content swap, so the references captured at
  // load go stale: re-query them after a swap (and once at load) and
  // re-render the playlists when the section is present. the dataset
  // guards keep a node that survives (the shell filter input) from
  // getting a second listener.
  // the filter button and the select toggle only make sense where
  // there is a track list to filter or select. the settings page
  // has neither, so both hide there — and come back on any other
  // page. [hidden] is forced to display:none by the global rule in
  // the stylesheet, so this works despite .menu-btn's display:flex.
  // called at load and from afterSwap, so it tracks both direct
  // loads and spa navigation.
  // views with no track list of their own. the top search/select
  // buttons used to hide here (settings, recaps, now), which read
  // as missing chrome (oz dec 19 2026) — they stay visible on
  // every view now, and tapping one routes to the library and
  // opens the filter / select mode there (pendingHeaderAction,
  // applied at the end of afterSwap).
  function noTrackListView() {
    var path = window.location.pathname || '';
    return path.indexOf('/settings/') === 0 ||
      path.indexOf('/recaps/') === 0 || path.indexOf('/now/') === 0;
  }
  var pendingHeaderAction = null; // 'filter' | 'select'
  function applyHeaderForPage() {
    if (filterBtn) filterBtn.hidden = false;
    if (selToggle) selToggle.hidden = false;
  }
  function headerActionFromNoList(action) {
    pendingHeaderAction = action;
    spaNavigate('/', true);
  }
  // artist/album pages get a download-all for the list on the page
  // (group download where the ui already groups; the index groups
  // are whole collections, so select mode covers those instead).
  function injectGroupDownload() {
    var path = window.location.pathname || '';
    if (!/^\/(artist|album)\/[^/]+\/$/.test(path)) return;
    var main = document.querySelector('#spa-content main');
    var ul = main && main.querySelector('ul.tracks');
    if (!main || !ul || main.querySelector('.group-download')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'group-download';
    btn.textContent = 'download all for offline';
    btn.addEventListener('click', function () {
      var ids = [];
      ul.querySelectorAll('a.t[data-id]').forEach(function (a) {
        ids.push(a.getAttribute('data-id'));
      });
      downloadTracks(ids);
    });
    main.insertBefore(btn, ul);
  }
  function refreshPageEls() {
    plSec = document.getElementById('playlists');
    plList = document.getElementById('playlist-list');
    plEmpty = document.getElementById('pl-empty');
    plName = document.getElementById('pl-name');
    plCreateBtn = document.getElementById('pl-create-btn');
    filterInput = document.getElementById('filter');
    filterWrap = document.getElementById('filter-wrap');
    if (plCreateBtn && !plCreateBtn.dataset.wired) {
      plCreateBtn.dataset.wired = '1';
      plCreateBtn.addEventListener('click', function () {
        var name = (plName.value || '').trim();
        if (!name) return;
        plName.value = '';
        createPlaylist(name);
      });
    }
    if (filterInput && !filterInput.dataset.wired) {
      filterInput.dataset.wired = '1';
      filterInput.addEventListener('input', applyFilter);
    }
    if (plSec) renderPlaylists();
    injectLibrarySortBar();
  }
  refreshPageEls();
  applyHeaderForPage();
  injectGroupDownload();
  // multi-select bar
  if (selToggle) selToggle.addEventListener('click', function () {
    if (selecting) exitSelect();
    else if (noTrackListView()) headerActionFromNoList('select');
    else enterSelect();
  });
  // header filter button: reveal the (hidden) filter input and focus
  // it; tapping again hides it and clears the query. (ctrl/cmd+alt+f
  // in the keydown listener below calls this too.)
  function toggleFilter() {
    closeMenus();
    // no track list on this view (settings/recaps/now): the
    // search button routes to the library and opens there.
    if (noTrackListView()) { headerActionFromNoList('filter'); return; }
    if (!filterWrap || !filterInput) return;
    if (filterWrap.hidden) {
      filterWrap.hidden = false;
      filterInput.focus();
    } else {
      filterWrap.hidden = true;
      filterInput.value = '';
      applyFilter();
    }
  }
  if (filterBtn) filterBtn.addEventListener('click', toggleFilter);
  // select multiple enters multi-select mode with nothing selected —
  // the top-bar checkbox icon, the ⋮ menu item, and the context menu
  // all land here. selecting everything is a separate step now: the
  // "select all" button in the selection bar (visible once selecting),
  // which takes every visible track. the context menu's
  // "select multiple" still enters with the one long-pressed track.
  if (moreSelect) moreSelect.addEventListener('click', function () {
    closeMenus();
    if (selecting) return;
    if (noTrackListView()) headerActionFromNoList('select');
    else enterSelect();
  });
  if (selAll) selAll.addEventListener('click', function () {
    if (!selecting) enterSelect();
    visibleIds().forEach(function (id) {
      if (!selected[id]) toggleSelect(id);
    });
    updateSelbar();
  });
  if (selPlay) selPlay.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    queue = ids.slice();
    queuePos = 0;
    baseQueue = null;
    shuffleOn = false;
    if (stationControl()) {
      renderQueueSheet();
      updateNbQpos();
      radioSendIntent('playlist',
        { tracks: ids.slice(), targetId: ids[0], targetIdx: 0 });
    } else {
      loadTrack(ids[0], true);
    }
    exitSelect();
  });
  if (selQueue) selQueue.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    if (stationControl()) {
      if (queuePos < 0 && !(stationState && stationState.current)) {
        queue = ids.slice();
        queuePos = 0;
        renderQueueSheet();
        updateNbQpos();
        radioSendIntent('playlist',
          { tracks: ids.slice(), targetId: ids[0], targetIdx: 0 });
      } else {
        queue = queue.concat(ids);
        renderFS();
        renderQueueSheet();
        radioSendIntent('queue-add', { tracks: ids.slice() });
      }
    } else if (!currentId) {
      queue = ids.slice();
      queuePos = 0;
      loadTrack(ids[0], false);
    } else {
      queue = queue.concat(ids);
      renderFS();
    }
    exitSelect();
  });
  if (selPlaylist) selPlaylist.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    openChooser(ids, function () { exitSelect(); });
  });
  if (selDownload) selDownload.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    downloadTracks(ids);
    exitSelect();
  });
  // tag actions (dec 11, 2026): buttons ship hidden in the chrome and
  // refreshTagAffordances unhides them only for a live /add session.
  if (selTags) selTags.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    openBulkTags(ids);
    exitSelect();
  });
  if (selRetag) selRetag.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    openRetagConfirm(ids);
    exitSelect();
  });
  if (selCancel) selCancel.addEventListener('click', exitSelect);
  // dismiss overlays
  document.addEventListener('click', function (ev) {
    if (ctxEl && !ctxEl.hidden && !ctxEl.contains(ev.target)) closeCtx();
    // tapping outside a header menu closes it, like a native drawer.
    // the drawer and its labels are excluded: tapping the hamburger
    // label toggles the checkbox itself, and tapping a drawer link is
    // handled by the spa navigation below (which closes the drawer).
    // the checkbox itself is excluded too: a label tap fires a second
    // click on the checkbox, which bubbles here — closing the drawer
    // on that event would undo the open it just performed.
    if (ev.target.closest && !ev.target.closest('#more-menu, .drawer, label[for="nav-toggle"], #nav-toggle')) closeMenus();
  });
  document.addEventListener('keydown', function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && ev.altKey && (ev.key === 'f' || ev.key === 'F')) {
      // ctrl/cmd+alt+f opens the filter; plain ctrl/cmd+f stays
      // the browser's find bar.
      // inert while typing anywhere (including the filter input itself).
      var t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      ev.preventDefault();
      toggleFilter();
      return;
    }
    if ((ev.key === 'Delete' || ev.key === 'Backspace') &&
        sheetOpen() && Object.keys(queueSelected).length) {
      var dt = ev.target;
      if (!(dt && (dt.tagName === 'INPUT' || dt.tagName === 'TEXTAREA' ||
          dt.tagName === 'SELECT' || dt.isContentEditable))) {
        ev.preventDefault();
        deleteSelectedQueueTracks();
        return;
      }
    }
    if (ev.key === 'Escape') {
      closeMenus();
      if (sheetOpen()) { closeSheet(); return; }
      if (fsEl && fsEl.classList.contains('viz-fs')) { setVizFullscreen(false); return; }
      if (fsEl && !fsEl.hidden) closeFS();
      closeCtx();
      closeChooser();
    }
    // desktop keyboard shortcuts: space/k play-pause, j previous,
    // l next, numpad, arrows, m/q/f — global across the app, not
    // just in the full-screen player — but never while typing: a
    // keypress in a text field, the filter, a select, a
    // checkbox/radio, or a contenteditable region is text or a
    // control, not a command. modifier combos (ctrl/cmd/alt) are
    // the browser's. a matched bind preventDefaults so space and
    // the arrows don't scroll the page or double-trigger a focused
    // button (a space keydown on a focused play button would both
    // fire this handler and click the button).
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var kt = ev.target;
    if (kt && (kt.tagName === 'TEXTAREA' || kt.tagName === 'SELECT' || kt.isContentEditable ||
        (kt.closest && kt.closest('[contenteditable]:not([contenteditable="false"])')) ||
        (kt.tagName === 'INPUT' && kt.type !== 'range'))) return;
    // custom keybinds (assets/keybinds.js): the stored map decides
    // what a key does — rebinds, extra binds, the arrow/m/q/f
    // defaults. with no stored map the registry returns the same
    // defaults; only if keybinds.js failed to load does the
    // hardcoded chain below run, exactly as before this change.
    if (window.__keybinds && window.__keybinds.actionFor) {
      var act = window.__keybinds.actionFor(ev);
      if (act) { ev.preventDefault(); runKeybindAction(act); }
      return;
    }
    var k = ev.key && ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
    if (k === ' ' || k === 'k') { ev.preventDefault(); toggle(); }
    else if (k === 'j') { playPrev(); }
    else if (k === 'l') { playNext(); }
    // numpad binds, by physical key: event.code doesn't change with
    // numlock, unlike event.key (numpad4 is '4' with numlock on and
    // 'arrowleft' with it off). same typing/modifier guards as the
    // letter keys above. 5 play-pause, 4 previous, 6 next, 0 stop,
    // * shuffle, + repeat.
    var c = ev.code || '';
    if (c === 'Numpad5') { toggle(); }
    else if (c === 'Numpad4') { playPrev(); }
    else if (c === 'Numpad6') { playNext(); }
    else if (c === 'Numpad0') { stopTrack(); }
    else if (c === 'NumpadMultiply') { toggleShuffle(); }
    else if (c === 'NumpadAdd') { cycleRepeat(); }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) postListen(true);
  });
  window.addEventListener('pagehide', function () {
    postListen(true);
    // closing the tab ends playback: one last paused beat, so the
    // now-playing state flips at once instead of going stale.
    stopNowHeartbeat();
    postNowPlaying(true, false);
  });

  // ---- single-page navigation -----------------------------------------
  // the shell (header, filter, now-bar, <audio>, full-screen player,
  // queue sheet) sits outside #spa-content, so it survives a swap:
  // the audio element is never re-created, the queue array and the
  // counters live on in this closure, and playback continues across
  // the navigation. what resets: the filter (cleared + hidden), any
  // multi-select (cleared — a selection belongs to its page), and the
  // /add polling (torn down, re-started on return). what does not
  // reset: the track, the play position, the queue, the now-bar, the
  // full-screen player, shuffle/repeat, the tap settings — and the
  // view itself: open groups, expanded artist rows and the scroll
  // position are remembered per page (in memory + sessionStorage)
  // and restored on return, so going to an artist page and back
  // leaves the home page as it was. a page with no saved state
  // starts collapsed at the top, as on a fresh load. a refresh still
  // reloads everything (the player resets, as before) and the
  // refreshed page is the right page, server-rendered.
  // track pages are NOT spa targets: they carry their own player.js
  // and no shell, so their links fall through to a full load — row
  // taps never navigate there anyway (they play inline).
  var activePageModule = null; // 'add' | 'settings' | 'recaps' | null
  function detectPageModule() {
    if (document.getElementById('add')) return 'add';
    if (document.getElementById('settings')) return 'settings';
    if (document.getElementById('stats')) return 'recaps';
    if (document.getElementById('now-state')) return 'now';
    if (document.getElementById('offline-list')) return 'offline';
    if (document.getElementById('local-list')) return 'local';
    return null;
  }
  function teardownPageModule() {
    if (activePageModule === 'add' && window.__spaAdd) window.__spaAdd.destroy();
    else if (activePageModule === 'settings' && window.__spaSettings) window.__spaSettings.destroy();
    else if (activePageModule === 'recaps' && window.__spaRecaps) window.__spaRecaps.destroy();
    else if (activePageModule === 'now' && window.__spaNow) window.__spaNow.destroy();
    else if (activePageModule === 'offline' && window.__spaOffline) window.__spaOffline.destroy();
    else if (activePageModule === 'local' && window.__spaLocal) window.__spaLocal.destroy();
    activePageModule = null;
  }
  function initPageModule() {
    teardownPageModule();
    activePageModule = detectPageModule();
    if (activePageModule === 'add' && window.__spaAdd) window.__spaAdd.init();
    else if (activePageModule === 'settings' && window.__spaSettings) window.__spaSettings.init();
    else if (activePageModule === 'recaps' && window.__spaRecaps) window.__spaRecaps.init();
    else if (activePageModule === 'now' && window.__spaNow) window.__spaNow.init();
    else if (activePageModule === 'offline' && window.__spaOffline) window.__spaOffline.init();
    else if (activePageModule === 'local' && window.__spaLocal) window.__spaLocal.init();
    if (window.__spaOfflineSettings) window.__spaOfflineSettings.init();
    // settings library-tags section is recreated by the swap; re-apply
    // the live-session gate + button wiring (dec 11, 2026).
    refreshTagAffordances();
  }
  function isSpaPath(path) {
    return /^\/(?:files\/|artists\/|albums\/|artist\/[^/]+\/|album\/[^/]+\/|playlists\/|settings\/|recaps\/|add\/|now\/|now\/[^/]+\/|offline\/|local\/)?$/.test(path);
  }
  function afterSwap() {
    // the /add session may have changed on the page just left (a login
    // at /add, most of all) — re-probe so the delete entry deletes in
    // place again instead of routing back to /add/ until a reload.
    checkAddAuth();
    exitSelect();
    closeCtx();
    closeChooser();
    closeTagSheet();
    closeSheet();
    closeMenus();
    setVizFullscreen(false);
    if (filterInput) {
      filterInput.value = '';
      if (filterWrap) filterWrap.hidden = true;
    }
    document.querySelectorAll('a.t').forEach(registerRow);
    document.querySelectorAll('ul.tracks').forEach(wireTrackList);
    wireGroups();
    wireArtistRows();
    pageAllLists();
    refreshPageEls();
    applyHeaderForPage();
    injectGroupDownload();
    if (window.PlayerOffline) window.PlayerOffline.decorateRows(document);
    applyFilter();
    markPlayingRow();
    renderFS();
    initPageModule();
    lastSpaPath = window.location.pathname;
    if (window.location.hash === '#queue') openSheet();
    restoreViewState(true);
    if (pendingHeaderAction) {
      var pending = pendingHeaderAction;
      pendingHeaderAction = null;
      if (pending === 'filter') toggleFilter();
      else if (pending === 'select' && !selecting) enterSelect();
    }
  }
  function spaNavigate(url, push, fromPath) {
    // remember where we were — groups, expanded artists, scroll —
    // before the swap replaces the content. fromPath is the page
    // being left; it defaults to the current url, which is right for
    // link clicks, but popstate has already moved the url by the time
    // it calls us, so it passes the departing path explicitly.
    saveViewState(fromPath || window.location.pathname);
    fetch(url).then(function (r) {
      if (!r.ok) throw new Error('fetch failed: ' + r.status);
      return r.text();
    }).then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var content = doc.getElementById('spa-content');
      var dest = document.getElementById('spa-content');
      if (!content || !dest) throw new Error('no spa content');
      dest.innerHTML = content.innerHTML;
      document.title = doc.title || document.title;
      if (push) {
        try { history.pushState({ spa: true, url: url }, '', url); } catch (e) { /* ignore */ }
      }
      afterSwap();
      // the login prompt never sits on the settings page — the
      // passcode form is right there.
      if ((window.location.pathname || '').indexOf('/settings/') === 0) hideOzPrompt();
    }).catch(function () {
      // anything unexpected — a failed fetch, a page without the
      // shell — falls back to a full load, so navigation never
      // silently dies.
      window.location.href = url;
    });
  }
  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    var a = ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    if (a.getAttribute('target') === '_blank' || a.hasAttribute('download')) return;
    var u;
    try { u = new URL(a.getAttribute('href'), window.location.href); } catch (e) { return; }
    if (u.origin !== window.location.origin) return;
    if (u.hash && u.pathname === window.location.pathname && u.search === window.location.search) {
      if (u.hash === '#queue') { ev.preventDefault(); closeMenus(); openSheet(); }
      return;
    }
    if (!isSpaPath(u.pathname)) return;
    ev.preventDefault();
    closeMenus();
    spaNavigate(u.href, true);
  });
  window.addEventListener('popstate', function () {
    // back/forward: re-fetch the url the bar now shows. a popstate to
    // a non-spa url (back to a track page, which was a full load)
    // reloads it instead.
    if (isSpaPath(window.location.pathname)) spaNavigate(window.location.href, false, lastSpaPath);
    else window.location.href = window.location.href;
  });
  window.__spa = { navigate: spaNavigate, isSpaPath: isSpaPath, afterSwap: afterSwap };

  // ---- remote control: the laplaya channel ---------------------------
  // a postMessage listener so an external page (e.g. a phone remote)
  // can drive this player. this REPLACES the old demo channel
  // (phone -> projector -> this demo), which was never used — deleted
  // Dec 10, 2026, and its track-page twin in assets/player.js went
  // with it. nothing else references the old channel.
  // origin-checked, same policy as the 343 embed (engine.js): this
  // origin, *.casuconsulto.click, *.vercel.app. anything else ignored.
  // commands (msg = {type:'laplaya', cmd, ...args}):
  //   play [{id}] — resume, or play a track id from this library
  //   pause, toggle, stop (pause + rewind to 0), next, prev
  //   seek {seconds} (relative) or {position} (absolute seconds)
  //   volume {level} 0-1, mute [{muted}] (toggle when omitted)
  //   shuffle [{on}] (toggle when omitted), repeat [{mode}] or cycle
  //   queue [{open}], fullscreen [{open}] (toggle when omitted)
  //   filter — reveal/focus the filter input
  //   getState — reply with the current state (no other action)
  // the player remembers the last controller ({source, origin}) and
  // posts {type:'laplaya', event:'state', ...} to it on play, pause,
  // track change, and after every accepted command (200ms settle).
  // note: audio.play() needs a user gesture somewhere on the
  // controller page first (browser autoplay rules) — a remote play
  // before anyone has interacted with the player may be blocked.
  var laplayaController = null;
  function laplayaAllowed(origin) {
    var o = origin || '';
    return o === window.location.origin
      || o.endsWith('.casuconsulto.click')
      || o.endsWith('.vercel.app');
  }
  function firstPlayableId() {
    // a remote play with nothing loaded yet needs a track to start from,
    // but visibleIds() is empty while every group is collapsed (the
    // default on the index). open the first group, exactly as a user
    // tapping into the library would, then take its first track.
    var vis = visibleIds();
    if (vis.length) return vis[0];
    var g = document.querySelector('details.group');
    if (g) g.open = true;
    vis = visibleIds();
    return vis.length ? vis[0] : (order.length ? order[0] : null);
  }
  function laplayaState() {
    var t = currentId && tracks[currentId];
    var duration = (audio.duration && isFinite(audio.duration)) ? audio.duration
      : (t && t.durationMs ? t.durationMs / 1000 : 0);
    return {
      type: 'laplaya',
      event: 'state',
      track: t ? {
        track_id: t.id,
        title: t.title,
        artist: t.artist,
        source: t.source,
        cover_url: t.cover || null,
        listen_url: SITE_ORIGIN + '/listen/' + t.id + '/',
        short_url: t.shortId ? SITE_ORIGIN + '/listen/' + t.shortId + '/' : null,
      } : null,
      is_playing: !!currentId && !audio.paused,
      position: Math.round(audio.currentTime * 10) / 10,
      duration: Math.round(duration * 10) / 10,
      queue: { position: queuePos, total: queue.length },
      shuffle: shuffleOn,
      repeat: repeatMode,
    };
  }
  function postLaPlayaState(source, origin) {
    var src = source || (laplayaController && laplayaController.source);
    var org = origin || (laplayaController && laplayaController.origin);
    if (!src || !src.postMessage || !org) return;
    try { src.postMessage(laplayaState(), org); } catch (e) { /* gone */ }
  }
  function setShuffle(on) {
    // toggleShuffle() is toggle-only and refuses to turn on when the
    // queue is under 2 tracks; only toggle when the state differs.
    if (typeof on === 'boolean') {
      if (on !== shuffleOn) toggleShuffle();
    } else {
      toggleShuffle();
    }
  }
  function setRepeat(mode) {
    if (mode === 'off' || mode === 'all' || mode === 'one') {
      repeatMode = mode;
      renderFS();
    } else {
      cycleRepeat();
    }
  }
  function laplayaSeek(msg) {
    var dur = (audio.duration && isFinite(audio.duration)) ? audio.duration : null;
    var target;
    if (typeof msg.position === 'number') target = msg.position;
    else if (typeof msg.seconds === 'number') target = audio.currentTime + msg.seconds;
    else return false;
    if (dur !== null) target = Math.max(0, Math.min(dur, target));
    else target = Math.max(0, target);
    audio.currentTime = target;
    lastTime = audio.currentTime;
    if (!fsScrubbing && fsSeek) fsSeek.value = audio.currentTime;
    if (fsElapsed) fsElapsed.textContent = fmt(audio.currentTime);
    return true;
  }
  function handleLaPlayaCommand(msg) {
    switch (msg.cmd) {
      case 'play':
        if (msg.id && tracks[msg.id]) { playFromList(msg.id); return true; }
        if (msg.id) return false; // unknown track id: do nothing
        if (currentId) { audio.play().catch(function () {}); return true; }
        var first = firstPlayableId();
        if (first) { playFromList(first); return true; }
        return false;
      case 'pause':
        audio.pause();
        return true;
      case 'toggle':
        toggle();
        return true;
      case 'stop':
        stopTrack();
        return true;
      case 'next':
        playNext();
        return true;
      case 'prev':
        playPrev();
        return true;
      case 'seek':
        return laplayaSeek(msg);
      case 'volume':
        if (typeof msg.level === 'number') {
          audio.volume = Math.max(0, Math.min(1, msg.level));
          return true;
        }
        return false;
      case 'mute':
        audio.muted = (typeof msg.muted === 'boolean') ? msg.muted : !audio.muted;
        return true;
      case 'shuffle':
        setShuffle(msg.on);
        return true;
      case 'repeat':
        setRepeat(msg.mode);
        return true;
      case 'queue':
        if (typeof msg.open === 'boolean') { if (msg.open) openSheet(); else closeSheet(); }
        else if (sheetOpen()) closeSheet(); else openSheet();
        return true;
      case 'fullscreen':
        if (typeof msg.open === 'boolean') { if (msg.open) openFS(); else closeFS(); }
        else if (fsEl && !fsEl.hidden) closeFS(); else openFS();
        return true;
      case 'filter':
        toggleFilter();
        return true;
      case 'getState':
        return true;
      default:
        return false;
    }
  }
  window.addEventListener('message', function (ev) {
    if (!laplayaAllowed(ev.origin)) return;
    var msg = ev.data || {};
    if (msg.type !== 'laplaya') return;
    var ok = handleLaPlayaCommand(msg);
    if (!ok) return;
    // remember the controller; state goes back to it on every change.
    laplayaController = { source: ev.source, origin: ev.origin };
    // let audio.play()/pause()/seek settle before reporting state.
    var src = ev.source;
    var origin = ev.origin;
    setTimeout(function () { postLaPlayaState(src, origin); }, 200);
  });

  setupMediaSession();
  startRemotePoll(); // oz-only command poll (no-op without a token)
  initRadioBar(); // stream (default) / direct mode bar, dec 16 2026
  refreshPageEls();
  renderFS();
  // the per-page module (add / settings / recaps) auto-ran its own
  // script on this full load; record which one is active so leaving
  // the page tears it down (see initPageModule / afterSwap).
  activePageModule = detectPageModule();
  // deep link: /#queue opens the queue sheet on load (the nav queue
  // item on pages without the player lands here).
  if (window.location.hash === '#queue') openSheet();
  // artist rows get their chevrons, and a load with saved view state
  // (a refresh after opening groups/artists) reopens what was open.
  // scrollTopIfEmpty is false here: on a full load the browser owns
  // scroll restoration, so no saved state means leave it alone.
  wireArtistRows();
  restoreViewState(false);
  // /listen/<id>/ pages: the queue is just that track, and the
  // full-screen player opens on load — playback itself still needs
  // the tap on the big play button (autoplay needs a gesture).
  // media session is wired by loadTrack, like any other track.
  var listenId = window.__listenId || null;
  if (listenId && tracks[listenId]) {
    queue = [listenId];
    queuePos = 0;
    baseQueue = null;
    loadTrack(listenId, false);
    openFS();
  }
  // the listen page body shows both link forms: copy link (semantic,
  // the default) and copy short link (the 8-char opaque form).
  var listenCopy = document.getElementById('listen-copy');
  if (listenCopy && listenId) listenCopy.addEventListener('click', function () { copyLink(listenId); });
  var listenShortCopy = document.getElementById('listen-short-copy');
  if (listenShortCopy && listenId) listenShortCopy.addEventListener('click', function () { copyShortLink(listenId); });
  // /playlist/<id>/ pages: the queue is the playlist's tracks, and the
  // full-screen player opens on load. the id comes from the pathname;
  // the playlist loads by fetch (see initPlaylistShare). the bare
  // /playlist/ url gets the pick-one state instead.
  var playlistShareMatch = window.location.pathname.match(/^\/playlist\/([^/]+)\/?$/);
  if (playlistShareMatch) {
    var shareId = playlistShareMatch[1];
    try { shareId = decodeURIComponent(shareId); } catch (e) { /* raw */ }
    initPlaylistShare(shareId);
  }
  else if (/^\/playlist\/?$/.test(window.location.pathname)) initPlaylistShare(null);
})();
