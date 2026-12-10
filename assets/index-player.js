// assets/index-player.js — inline playback, queue, playlists,
// full-screen player, slide-up queue sheet, table rows, long-press
// menu, multi-select, lazy reveal and share-to-remix on the library
// index (and artist/album pages, which carry the same chrome ids, so
// this file works unmodified there). tap settings live on /settings/
// now (their own page, wired by assets/settings.js); this file only
// READS them from localstorage. there is no up-next section on browsing
// pages and no queue list in the full-screen player: the queue lives
// in a bottom sheet (#qsheet) that is hidden unless engaged — tap the
// now-bar / its chevron, the nav queue item, or the queue button in
// the full-screen player. the sheet shows the FULL queue — played
// tracks stay visible above the current one, clickable to jump back.
// the <audio> element is the streaming engine (progressive playback,
// seeking works, fine on ios safari); js owns the controls and the
// tracking. tapping a track row plays it here instead of opening its
// page — plain clicks only: ctrl/cmd/shift/middle click still open the
// track page, and with js off the links work exactly as before. taps
// during playback never navigate away: the now-bar opens the full-screen
// player, track pages are share targets only.
// tap action (settings, localstorage, per device): play here (queue =
// tapped track + visible list after it), add to queue & play (append to
// the end, jump to it, play now), replace queue & play (queue = just that
// song). a second setting opens the full-screen player on tap.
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
// one page never carries to the next. /add, /settings/ and /recaps/
// re-init through their window.__spa* hooks (see afterSwap); /add's
// polling is torn down on leaving, so it never leaks.
(function () {
  var audio = document.getElementById('player');
  if (!audio) return;
  var SITE_ORIGIN = window.location.origin;

  // ---- settings (localstorage, per device — a ui preference, not data) --
  // read-only here: the controls live on /settings/ (assets/settings.js).
  var LS_TAP = 'player:tapAction';
  var LS_OPEN = 'player:openPlayer';
  var settings = { tap: 'here', openPlayer: false };
  try {
    var st = window.localStorage.getItem(LS_TAP);
    if (st === 'here' || st === 'add' || st === 'replace') settings.tap = st;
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
      link: a,
    };
    if (!t.id || !t.audioUrl) return;
    var existing = tracks[t.id];
    if (existing) {
      existing.link = a;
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
      addPlusButton(a, t.id);
      return;
    }
    tracks[t.id] = t;
    order.push(t.id);
    addPlusButton(a, t.id);
  }
  document.querySelectorAll('a.t').forEach(registerRow);
  window.__playerRegisterRows = function (container) {
    if (!container || !container.querySelectorAll) return;
    container.querySelectorAll('a.t').forEach(registerRow);
  };

  // ---- elements ------------------------------------------------------
  var nowbar = document.getElementById('nowbar');
  var nbPlay = document.getElementById('nb-play');
  var nbPrev = document.getElementById('nb-prev');
  var nbNext = document.getElementById('nb-next');
  var nbTitle = document.getElementById('nb-title');
  var nbSeek = document.getElementById('nb-seek');
  var nbElapsed = document.getElementById('nb-elapsed');
  var nbTotal = document.getElementById('nb-total');
  var nbQueue = document.getElementById('nb-queue');
  var plSec = document.getElementById('playlists');
  var plList = document.getElementById('playlist-list');
  var plEmpty = document.getElementById('pl-empty');
  var plName = document.getElementById('pl-name');
  var plCreateBtn = document.getElementById('pl-create-btn');
  var selToggle = document.getElementById('sel-toggle');
  var selbar = document.getElementById('selbar');
  var selCount = document.getElementById('sel-count');
  var selPlay = document.getElementById('sel-play');
  var selQueue = document.getElementById('sel-queue');
  var selPlaylist = document.getElementById('sel-playlist');
  var selCancel = document.getElementById('sel-cancel');
  var fsEl = document.getElementById('fs');
  var fsClose = document.getElementById('fs-close');
  var fsTitle = document.getElementById('fs-title');
  var fsArtist = document.getElementById('fs-artist');
  var fsArtTitle = document.getElementById('fs-art-title');
  var fsArtImg = document.getElementById('fs-art-img');
  var fsPlay = document.getElementById('fs-play');
  var fsPrev = document.getElementById('fs-prev');
  var fsNext = document.getElementById('fs-next');
  var fsSeek = document.getElementById('fs-seek');
  var fsElapsed = document.getElementById('fs-elapsed');
  var fsTotal = document.getElementById('fs-total');
  var fsShuffle = document.getElementById('fs-shuffle');
  var fsRepeat = document.getElementById('fs-repeat');
  var fsShare = document.getElementById('fs-share');
  var fsLyrics = document.getElementById('fs-lyrics');
  var fsLyricsText = document.getElementById('fs-lyrics-text');
  var fsQueueBtn = document.getElementById('fs-queue-btn');
  var qsEl = document.getElementById('qsheet');
  var qsBackdrop = document.getElementById('qs-backdrop');
  var qsClose = document.getElementById('qs-close');
  var qsOpenPlayer = document.getElementById('qs-open-player');
  var qsNow = document.getElementById('qs-now');
  var qsList = document.getElementById('qs-list');
  var navQueue = document.getElementById('nav-queue');
  var navToggle = document.getElementById('nav-toggle');
  var ctxEl = document.getElementById('ctx');
  var toastEl = document.getElementById('toast');
  var filterInput = document.getElementById('filter');
  var filterWrap = document.getElementById('filter-wrap');
  var moreFilter = document.getElementById('more-filter');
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
  var scrubbing = false;
  var fsScrubbing = false;
  var shuffleOn = false;
  var baseQueue = null; // queue order before shuffle, restored on toggle-off
  var repeatMode = 'off'; // off | all | one
  var selecting = false;
  var selected = {};   // id -> true, in multi-select mode
  var lpTimer = null;  // long-press timer
  var lpFired = false; // a long-press just fired; swallow the next click
  var ctxId = null;
  var toastTimer = null;

  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  function setButtons(state) {
    var label = state === 'playing' ? 'pause' : 'play';
    if (nbPlay) nbPlay.textContent = label;
    if (fsPlay) fsPlay.textContent = label;
  }
  function toggle() {
    if (!currentId) return;
    if (audio.paused) audio.play().catch(function () {});
    else audio.pause();
  }
  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 2500);
  }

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
    var body = JSON.stringify({ track_id: currentId, listened_seconds: delta });
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon('/api/player/listen', new Blob([body], { type: 'application/json' }));
    } else {
      fetch('/api/player/listen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
      }).catch(function () {});
    }
  }
  function logPlay() {
    if (logged || !currentId) return;
    logged = true;
    // send only the seconds not already reported as listen deltas, so the
    // play event never double-counts time the server already has.
    var delta = Math.round(listened) - reported;
    reported = Math.round(listened);
    fetch('/api/player/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_id: currentId, listened_seconds: delta }),
    }).catch(function () {});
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
      // artwork: the track's cover when it has one (an /add download),
      // else the app icon — seed tracks have no cover art. without
      // artwork the lock screen / control center shows a blank tile.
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
    // playlist's track expander on /playlists/). paged-out rows (lazy
    // reveal) are still in context — they are part of the list, just
    // not rendered yet.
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
  function ensureRowVisible(id) {
    var t = tracks[id];
    if (!t) return;
    var li = t.link.closest('li');
    if (li) li.classList.remove('pg-hidden');
  }
  function markPlayingRow() {
    document.querySelectorAll('li.playing').forEach(function (li) {
      li.classList.remove('playing');
    });
    var t = currentId && tracks[currentId];
    if (t && t.link) {
      var li = t.link.closest('li');
      if (li) {
        li.classList.add('playing');
        ensureRowVisible(currentId);
      }
    }
  }
  function loadTrack(id, autoplay) {
    var t = tracks[id];
    if (!t) return;
    finishTrack();
    currentId = id;
    listened = 0; reported = 0; logged = false; lastTime = null;
    audio.src = t.audioUrl;
    audio.load();
    if (nbTitle) nbTitle.textContent = t.title + ' — ' + t.artist;
    if (nbTotal) nbTotal.textContent = fmt(t.durationMs / 1000);
    if (nbSeek) { nbSeek.max = Math.floor(t.durationMs / 1000); nbSeek.value = 0; }
    if (nbElapsed) nbElapsed.textContent = '0:00';
    if (nowbar) nowbar.hidden = false;
    markPlayingRow();
    updateMediaSession(t);
    renderFS();
    if (autoplay) audio.play().catch(function () {});
  }
  function playFromList(id) {
    var vis = visibleIds();
    var i = vis.indexOf(id);
    queue = i < 0 ? [id] : vis.slice(i);
    queuePos = 0;
    baseQueue = null;
    shuffleOn = false;
    loadTrack(id, true);
  }
  function addToQueueAndPlay(id) {
    if (!currentId) {
      queue = [id];
      queuePos = 0;
      loadTrack(id, true);
      return;
    }
    queue.push(id);
    queuePos = queue.length - 1;
    loadTrack(id, true);
  }
  function playNextItem(id) {
    // context menu "play next": right after the current track.
    if (!currentId) { playFromList(id); return; }
    queue.splice(queuePos + 1, 0, id);
    renderFS();
  }
  function addToQueue(id) {
    if (!currentId) {
      queue = [id];
      queuePos = 0;
      loadTrack(id, false);
      return;
    }
    queue.push(id);
    renderFS();
  }
  function handleTap(id) {
    if (settings.tap === 'add') addToQueueAndPlay(id);
    else if (settings.tap === 'replace') {
      queue = [id];
      queuePos = 0;
      baseQueue = null;
      shuffleOn = false;
      loadTrack(id, true);
    } else {
      playFromList(id);
    }
    if (settings.openPlayer) openFS();
  }
  function playNext() {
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
    renderFS();
  }
  function cycleRepeat() {
    repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
    renderFS();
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
    var t = currentId && tracks[currentId];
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
  }

  // ---- queue sheet (bottom sheet, hidden unless engaged) -----------------
  // an overlay like the full-screen player, NOT a page: navigating away
  // would stop playback and lose the in-memory queue. closing it just
  // hides it — it returns you to wherever you were (the player, or the
  // list), never anywhere else.
  function openSheet() {
    if (!qsEl) return;
    renderQueueSheet();
    qsEl.hidden = false;
    if (qsBackdrop) qsBackdrop.hidden = false;
    // rAF so the translateY transition runs from the hidden position.
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { qsEl.classList.add('open'); });
    });
  }
  function closeSheet() {
    if (!qsEl) return;
    qsEl.classList.remove('open');
    qsEl.hidden = true;
    if (qsBackdrop) qsBackdrop.hidden = true;
  }
  function sheetOpen() {
    return !!(qsEl && !qsEl.hidden);
  }

  // ---- full-screen player ---------------------------------------------
  function renderFS() {
    if (!fsEl) return;
    var t = currentId && tracks[currentId];
    if (fsTitle) fsTitle.textContent = t ? t.title : 'nothing playing';
    if (fsArtist) fsArtist.textContent = t ? t.artist + (t.album ? ' · ' + t.album : '') + ' · ' + fmt(t.durationMs / 1000) : '';
    if (fsArtImg) {
      // real cover art when the track has it (an /add download); the
      // typographic panel otherwise.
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
    if (fsPlay) fsPlay.textContent = audio.paused ? 'play' : 'pause';
    if (fsShuffle) {
      fsShuffle.textContent = shuffleOn ? 'shuffle on' : 'shuffle off';
      fsShuffle.classList.toggle('on', shuffleOn);
    }
    if (fsRepeat) {
      fsRepeat.textContent = 'repeat ' + repeatMode;
      fsRepeat.classList.toggle('on', repeatMode !== 'off');
    }
    renderFSLyrics();
    renderQueueSheet();
  }

  // ---- lyrics (full-screen player) --------------------------------------
  // data.json carries the lyrics — multi-KB text, so the DOM registry
  // (data-* attributes) is the wrong place for it. fetched once, lazily,
  // and cached; the panel shows only when the current track has lyrics,
  // and stays hidden while the fetch is in flight or the track has none.
  var lyricsById = null; // id -> lyrics string, once /data.json loads
  var lyricsFetching = false;
  function fetchLyrics() {
    if (lyricsById || lyricsFetching) return;
    lyricsFetching = true;
    fetch('/data.json').then(function (r) { return r.json(); }).then(function (list) {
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
    renderFS();
  }
  function closeFS() {
    if (fsEl) fsEl.hidden = true;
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
    var url = SITE_ORIGIN + t.href;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        function () { showToast('track link copied'); },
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
  function ensureFullRegistry() {
    if (fullRegistryPromise) return fullRegistryPromise;
    fullRegistryPromise = fetch('/data.json').then(function (r) { return r.json(); }).then(function (list) {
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
        var titleEl = document.createElement('span');
        titleEl.className = 't-title';
        titleEl.textContent = t.title || '';
        a.appendChild(titleEl);
        registerRow(a);
      });
    }).catch(function () { /* registry stays partial; lists still render */ });
    return fullRegistryPromise;
  }
  // one track row, as the static pages render it — same classes and
  // data attributes, so the delegated list wiring and the registry
  // treat it exactly like a build-time row.
  function playlistTrackRow(t) {
    var li = document.createElement('li');
    li.setAttribute('data-title', ((t.title || '') + ' ' + (t.artist || '')).toLowerCase());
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
  function renderPlaylists() {
    if (!plSec || !plList) return;
    plSec.hidden = false;
    // the track expanders need the registry; the names render either way.
    ensureFullRegistry().then(function () {
    api('/api/player/playlists').then(function (d) {
      var lists = (d && d.playlists) || [];
      plList.innerHTML = '';
      if (plEmpty) plEmpty.style.display = lists.length ? 'none' : '';
      lists.forEach(function (p) {
        var li = document.createElement('li');
        var name = document.createElement('span');
        name.className = 'pl-name';
        name.textContent = p.name + ' (' + p.track_count + ' track' + (p.track_count === 1 ? '' : 's') + ')';
        var playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.textContent = 'play';
        playBtn.addEventListener('click', function () { playPlaylist(p.id); });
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
        li.appendChild(name);
        li.appendChild(playBtn);
        li.appendChild(delBtn);
        // the playlist's tracks, behind an expander — loaded once, on
        // first open, from the playlist detail + the full registry.
        var det = document.createElement('details');
        det.className = 'pl-tracks';
        var sum = document.createElement('summary');
        sum.textContent = 'tracks (' + p.track_count + ')';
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
          }).catch(function () {
            tul.innerHTML = '<li><span class="sub">couldn\u2019t load these tracks.</span></li>';
          });
        });
        plList.appendChild(li);
      });
    }).catch(function () { /* playlists are optional; the library still works */ });
    });
  }
  function playPlaylist(id) {
    api('/api/player/playlist?id=' + encodeURIComponent(id)).then(function (d) {
      var ids = (d && d.playlist && d.playlist.tracks) || [];
      ids = ids.filter(function (tid) { return tracks[tid]; });
      if (!ids.length) return;
      queue = ids.slice();
      queuePos = 0;
      baseQueue = null;
      shuffleOn = false;
      loadTrack(queue[0], true);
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
    trackIds = (trackIds || []).filter(function (id) { return tracks[id]; });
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
      ['add to playlist…', function () { closeCtx(); openChooser([id]); }],
      [t.onSuno
        ? 'share to tacitus · remix on suno'
        : 'share to tacitus · remix on suno (not on suno yet)',
       function () { closeCtx(); shareTrack(id); }],
      ['copy track link', function () { closeCtx(); copyLink(id); }],
      ['select', function () { closeCtx(); enterSelect(id); }],
    ];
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
    if (selbar) selbar.hidden = false;
    if (id) toggleSelect(id);
    else updateSelbar();
  }
  function exitSelect() {
    selecting = false;
    selected = {};
    document.body.classList.remove('selecting');
    document.querySelectorAll('li.selected').forEach(function (li) {
      li.classList.remove('selected');
    });
    if (selbar) selbar.hidden = true;
  }

  // ---- lazy reveal (progressive enhancement only) --------------------------
  // the static html still ships every row (no-js rule) — paging only keeps
  // the rendered rows small so big groups scroll smoothly.
  //
  // the only trigger used to be a single IntersectionObserver on the
  // sentinel. that works for groups (observed on toggle, in a settled
  // layout) but proved unreliable for flat lists observed at load on
  // ios safari: the observer can miss the intersection entirely and,
  // with no other trigger, rows past 50 never appear. so there is a
  // second trigger now — a passive scroll/resize check that looks at
  // where the sentinel actually sits (getBoundingClientRect) and
  // reveals more when it is near the viewport. either trigger works;
  // both call revealMore. this also covers a browser with no
  // IntersectionObserver at all, where paging used to hide rows with
  // nothing able to reveal them.
  var PAGE_SIZE = 50;
  var pgObserver = null;
  if ('IntersectionObserver' in window) {
    pgObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting && en.target.parentNode) revealMore(en.target.parentNode);
      });
    }, { rootMargin: '400px' });
  }
  var pgTicking = false;
  function checkSentinels() {
    pgTicking = false;
    var vh = window.innerHeight || 0;
    document.querySelectorAll('li.pg-sentinel').forEach(function (sent) {
      var ul = sent.parentNode;
      if (!ul) return;
      var guard = 0;
      while (guard++ < 40) {
        var r = sent.getBoundingClientRect();
        if (r.top >= vh + 800 || r.bottom <= -800) break;
        if (!ul.querySelectorAll(':scope > li.pg-hidden').length) break;
        revealMore(ul);
        if (!sent.parentNode) break; // sentinel removed: list exhausted
      }
    });
  }
  function scheduleSentinelCheck() {
    if (pgTicking) return;
    pgTicking = true;
    if ('requestAnimationFrame' in window) requestAnimationFrame(checkSentinels);
    else setTimeout(checkSentinels, 0);
  }
  window.addEventListener('scroll', scheduleSentinelCheck, { passive: true });
  window.addEventListener('resize', scheduleSentinelCheck);
  function ulRows(ul) {
    return Array.prototype.filter.call(ul.children, function (el) {
      return el.tagName === 'LI' && !el.classList.contains('pg-sentinel');
    });
  }
  function applyPaging(ul) {
    if (!ul) return;
    var rows = ulRows(ul);
    if (rows.length <= PAGE_SIZE) { clearPaging(ul); return; }
    rows.forEach(function (li, i) {
      if (i >= PAGE_SIZE) li.classList.add('pg-hidden');
      else li.classList.remove('pg-hidden');
    });
    var sent = ul.querySelector(':scope > li.pg-sentinel');
    if (!sent) {
      sent = document.createElement('li');
      sent.className = 'pg-sentinel';
      sent.innerHTML = '<span class="sub">scroll for more…</span>';
      ul.appendChild(sent);
    }
    if (pgObserver) pgObserver.observe(sent);
    // if the sentinel is already near the viewport (tall screen, short
    // list), reveal now instead of waiting for a scroll that may never
    // come — the scroll check is the fallback for the observer.
    scheduleSentinelCheck();
  }
  function clearPaging(ul) {
    if (!ul) return;
    ul.querySelectorAll(':scope > li.pg-hidden').forEach(function (li) {
      li.classList.remove('pg-hidden');
    });
    var sent = ul.querySelector(':scope > li.pg-sentinel');
    if (sent) {
      if (pgObserver) pgObserver.unobserve(sent);
      sent.parentNode.removeChild(sent);
    }
  }
  function revealMore(ul) {
    if (!ul) return;
    var hidden = ul.querySelectorAll(':scope > li.pg-hidden');
    if (!hidden.length) { clearPaging(ul); return; }
    for (var i = 0; i < PAGE_SIZE && i < hidden.length; i++) {
      hidden[i].classList.remove('pg-hidden');
    }
    if (ul.querySelectorAll(':scope > li.pg-hidden').length === 0) clearPaging(ul);
  }

  // ---- filter (moved here from the inline script, so artist pages get it) --
  function applyFilter() {
    var q = filterInput ? filterInput.value.trim().toLowerCase() : '';
    document.querySelectorAll('ul.tracks').forEach(function (ul) {
      var sec = ul.closest('details.group');
      var hit = false;
      ulRows(ul).forEach(function (li) {
        var show = !q || (li.getAttribute('data-title') || '').indexOf(q) > -1;
        li.style.display = show ? '' : 'none';
        if (show) hit = true;
      });
      if (sec) {
        sec.style.display = hit ? '' : 'none';
        sec.open = !!q && hit;
      }
      if (q) clearPaging(ul); // filtered: show every match
      else if (!sec || sec.open) applyPaging(ul);
    });
    // artist rows on the index (ul.artist-rows): filter by artist name.
    // the soundcloud section is a details.group like the rest now, so
    // the filter opens it on a match and hides it on a miss — the same
    // as the track groups above. with no query the open state is the
    // user's own; the filter never forces it.
    document.querySelectorAll('ul.artist-rows').forEach(function (ul) {
      var hit = false;
      ulRows(ul).forEach(function (li) {
        var show = !q || (li.getAttribute('data-title') || '').indexOf(q) > -1;
        li.style.display = show ? '' : 'none';
        if (show) hit = true;
      });
      var wrap = ul.closest('#sc-artists');
      if (wrap) wrap.style.display = (!q || hit) ? '' : 'none';
      var sec = ul.closest('details.group');
      if (sec) {
        sec.style.display = (!q || hit) ? '' : 'none';
        if (q) sec.open = hit;
      }
    });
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
      if (!li || li.classList.contains('pg-sentinel')) return;
      var a = li.querySelector('a.t');
      if (!a) return;
      var id = a.getAttribute('data-id');
      if (!id) return;
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      if (selecting) { toggleSelect(id); return; }
      handleTap(id);
    });
    ul.addEventListener('pointerdown', function (ev) {
      if (selecting) return;
      if (ev.pointerType !== 'touch' && ev.pointerType !== 'pen') return;
      var li = ev.target.closest('li');
      if (!li || li.classList.contains('pg-sentinel')) return;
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
      if (!li || li.classList.contains('pg-sentinel')) return;
      var a = li.querySelector('a.t');
      if (!a) return;
      openCtx(a.getAttribute('data-id'), ev.clientX, ev.clientY);
    });
  }
  document.querySelectorAll('ul.tracks').forEach(wireTrackList);

  // (+ button on each row lives in registerRow above, so rows added
  // after load get one too.)

  // ---- group open/close: page the list when it opens -----------------------
  // a named function so swapped-in groups get the same wiring (afterSwap).
  function wireGroups() {
    document.querySelectorAll('details.group').forEach(function (sec) {
      if (sec.dataset.pgWired) return;
      sec.dataset.pgWired = '1';
      sec.addEventListener('toggle', function () {
        if (sec.open) applyPaging(sec.querySelector('ul.tracks'));
      });
    });
  }
  wireGroups();
  // flat lists (artist pages) get paging at load; grouped lists on open.
  function pageFlatLists() {
    document.querySelectorAll('ul.tracks').forEach(function (ul) {
      if (!ul.closest('details.group')) applyPaging(ul);
    });
  }
  pageFlatLists();

  // ---- audio events --------------------------------------------------------
  audio.addEventListener('loadedmetadata', function () {
    if (audio.duration && isFinite(audio.duration)) {
      if (nbSeek) nbSeek.max = audio.duration;
      if (nbTotal) nbTotal.textContent = fmt(audio.duration);
      if (fsSeek) fsSeek.max = audio.duration;
      if (fsTotal) fsTotal.textContent = fmt(audio.duration);
    }
  });
  audio.addEventListener('timeupdate', function () {
    if (!audio.paused) {
      if (lastTime !== null) {
        var d = audio.currentTime - lastTime;
        // timeupdate fires ~4x a second; anything bigger is a seek or a
        // throttled timer, not listened time.
        if (d >= 0 && d <= 1.5) listened += d;
      }
      lastTime = audio.currentTime;
    }
    if (!scrubbing && nbSeek) nbSeek.value = audio.currentTime;
    if (nbElapsed) nbElapsed.textContent = fmt(audio.currentTime);
    if (!fsScrubbing && fsSeek) fsSeek.value = audio.currentTime;
    if (fsElapsed) fsElapsed.textContent = fmt(audio.currentTime);
    maybeLogPlay();
  });
  audio.addEventListener('play', function () {
    lastTime = audio.currentTime;
    setButtons('playing');
    setPlaybackState();
  });
  audio.addEventListener('pause', function () {
    lastTime = null;
    setButtons('paused');
    setPlaybackState();
    postListen(false);
  });
  audio.addEventListener('ended', function () {
    finishTrack();
    if (repeatMode === 'one') {
      loadTrack(currentId, true);
      return;
    }
    playNext();
  });
  audio.addEventListener('error', function () {
    // unplayable file (404 etc.) — skip ahead instead of stalling.
    if (audio.error && queuePos >= 0 && queuePos + 1 < queue.length) playNext();
  });

  // ---- controls --------------------------------------------------------------
  if (nbSeek) {
    nbSeek.addEventListener('input', function () {
      scrubbing = true;
      audio.currentTime = parseFloat(nbSeek.value) || 0;
      lastTime = audio.currentTime;
      if (nbElapsed) nbElapsed.textContent = fmt(audio.currentTime);
    });
    nbSeek.addEventListener('change', function () { scrubbing = false; });
  }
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
    if (idx >= 0 && idx < queue.length) {
      queuePos = idx;
      loadTrack(queue[idx], true);
    }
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
  // tapping the now-bar (not a button or the seek bar) slides the queue
  // sheet up; the chevron button does the same. the full-screen player
  // opens from the sheet, or on tap when the setting says so.
  if (nbQueue) nbQueue.addEventListener('click', function (ev) {
    ev.stopPropagation();
    if (!currentId) return;
    openSheet();
  });
  if (nowbar) nowbar.addEventListener('click', function (ev) {
    if (ev.target.closest('button, input, a')) return;
    if (!currentId) return;
    openSheet();
  });
  // ---- page elements that live inside #spa-content -------------------
  // the playlists section, the create button and the filter input are
  // re-created on every content swap, so the references captured at
  // load go stale: re-query them after a swap (and once at load) and
  // re-render the playlists when the section is present. the dataset
  // guards keep a node that survives (the shell filter input) from
  // getting a second listener.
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
  }
  refreshPageEls();
  // multi-select bar
  if (selToggle) selToggle.addEventListener('click', function () {
    if (selecting) exitSelect();
    else enterSelect();
  });
  // 3-dot menu: filter reveals the (hidden) filter input and focuses
  // it; tapping filter again hides it and clears the query. select all
  // enters multi-select mode with every visible track selected.
  // (select-all is the menu path; the long-press / right-click menu's
  // "select" still enters multi-select with one track, as before.)
  if (moreFilter) moreFilter.addEventListener('click', function () {
    closeMenus();
    if (!filterWrap || !filterInput) return;
    if (filterWrap.hidden) {
      filterWrap.hidden = false;
      filterInput.focus();
    } else {
      filterWrap.hidden = true;
      filterInput.value = '';
      applyFilter();
    }
  });
  if (moreSelect) moreSelect.addEventListener('click', function () {
    closeMenus();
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
    loadTrack(ids[0], true);
    exitSelect();
  });
  if (selQueue) selQueue.addEventListener('click', function () {
    var ids = orderedSelection();
    if (!ids.length) return;
    if (!currentId) {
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
    if (ev.key === 'Escape') {
      closeMenus();
      if (sheetOpen()) { closeSheet(); return; }
      if (fsEl && !fsEl.hidden) closeFS();
      closeCtx();
      closeChooser();
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) postListen(true);
  });
  window.addEventListener('pagehide', function () { postListen(true); });

  // ---- single-page navigation -----------------------------------------
  // the shell (header, filter, now-bar, <audio>, full-screen player,
  // queue sheet) sits outside #spa-content, so it survives a swap:
  // the audio element is never re-created, the queue array and the
  // counters live on in this closure, and playback continues across
  // the navigation. what resets: the content itself (groups start
  // collapsed, as on a fresh load), the filter (cleared + hidden),
  // any multi-select (cleared — a selection belongs to its page),
  // the /add polling (torn down, re-started on return), and the
  // scroll position (top, unless the destination is #queue). what
  // does not reset: the track, the play position, the queue, the
  // now-bar, the full-screen player, shuffle/repeat, the tap settings.
  // a refresh still reloads everything (the player resets, as before)
  // and the refreshed page is the right page, server-rendered.
  // track pages are NOT spa targets: they carry their own player.js
  // and no shell, so their links fall through to a full load — row
  // taps never navigate there anyway (they play inline).
  var activePageModule = null; // 'add' | 'settings' | 'recaps' | null
  function detectPageModule() {
    if (document.getElementById('add')) return 'add';
    if (document.getElementById('settings')) return 'settings';
    if (document.getElementById('stats')) return 'recaps';
    return null;
  }
  function teardownPageModule() {
    if (activePageModule === 'add' && window.__spaAdd) window.__spaAdd.destroy();
    else if (activePageModule === 'settings' && window.__spaSettings) window.__spaSettings.destroy();
    else if (activePageModule === 'recaps' && window.__spaRecaps) window.__spaRecaps.destroy();
    activePageModule = null;
  }
  function initPageModule() {
    teardownPageModule();
    activePageModule = detectPageModule();
    if (activePageModule === 'add' && window.__spaAdd) window.__spaAdd.init();
    else if (activePageModule === 'settings' && window.__spaSettings) window.__spaSettings.init();
    else if (activePageModule === 'recaps' && window.__spaRecaps) window.__spaRecaps.init();
  }
  function isSpaPath(path) {
    return /^\/(?:files\/|artists\/|albums\/|artist\/[^/]+\/|album\/[^/]+\/|playlists\/|settings\/|recaps\/|add\/)?$/.test(path);
  }
  function afterSwap() {
    exitSelect();
    closeCtx();
    closeChooser();
    closeSheet();
    closeMenus();
    if (filterInput) {
      filterInput.value = '';
      if (filterWrap) filterWrap.hidden = true;
    }
    document.querySelectorAll('a.t').forEach(registerRow);
    document.querySelectorAll('ul.tracks').forEach(wireTrackList);
    wireGroups();
    pageFlatLists();
    refreshPageEls();
    applyFilter();
    markPlayingRow();
    renderFS();
    initPageModule();
    if (window.location.hash === '#queue') openSheet();
    else if (window.scrollTo) window.scrollTo(0, 0);
  }
  function spaNavigate(url, push) {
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
    if (isSpaPath(window.location.pathname)) spaNavigate(window.location.href, false);
    else window.location.href = window.location.href;
  });
  window.__spa = { navigate: spaNavigate, isSpaPath: isSpaPath, afterSwap: afterSwap };

  // ---- remote control (phone -> projector -> this demo) --------------
  // a postMessage listener so a presentation page can drive this player
  // from a phone remote. allow-list only: named commands, no eval, no
  // generic code. origin-checked: the presentation page on
  // casuconsulto.click, plus localhost (your own machine, for local
  // testing only). the projector page is the middleman — the phone never
  // talks to this demo directly, and demo commands travel on their own
  // channel, never mixed into the slide-state channel.
  // commands: play, pause, toggle, next, prev, queue, open-player,
  //   close, status (no action, just the state reply), play <track-id>
  //   (arg = a track id from this library).
  // every accepted command gets a best-effort reply to the sender:
  //   {type:'demo-state', demo:'tunes', ok, cmd, state, track, queuePos,
  //    queueLen} — state is 'playing' | 'paused' | 'idle'.
  // note: audio.play() needs a user gesture somewhere on the projector
  // page first (browser autoplay rules) — a remote play before anyone
  // has interacted with the player may be blocked, and the reply will
  // say 'paused' in that case. once a track has been started once,
  // remote play/pause/next/prev work.
  var REMOTE_ORIGINS = ['https://casuconsulto.click'];
  var REMOTE_LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
  function remoteAllowed(origin) {
    if (REMOTE_ORIGINS.indexOf(origin) > -1) return true;
    return REMOTE_LOCALHOST.test(origin || '');
  }
  function remoteState() {
    var t = currentId && tracks[currentId];
    return {
      type: 'demo-state',
      demo: 'tunes',
      state: !currentId ? 'idle' : (audio.paused ? 'paused' : 'playing'),
      track: t ? { id: t.id, title: t.title, artist: t.artist } : null,
      queuePos: queuePos,
      queueLen: queue.length,
    };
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
  function handleRemoteCommand(cmd, arg) {
    switch (cmd) {
      case 'play':
        if (arg && tracks[arg]) { playFromList(arg); return true; }
        if (arg) return false; // unknown track id: do nothing, say so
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
      case 'next':
        playNext();
        return true;
      case 'prev':
        playPrev();
        return true;
      case 'queue':
        openSheet();
        return true;
      case 'open-player':
        openFS();
        return true;
      case 'close':
        if (sheetOpen()) { closeSheet(); return true; }
        if (fsEl && !fsEl.hidden) { closeFS(); return true; }
        return false;
      case 'status':
        return true;
      default:
        return false;
    }
  }
  window.addEventListener('message', function (ev) {
    if (!remoteAllowed(ev.origin)) return;
    var msg = ev.data || {};
    if (msg.type !== 'demo-command') return;
    var ok = handleRemoteCommand(msg.cmd, msg.arg);
    // let audio.play()/pause() settle before reporting state.
    var src = ev.source;
    var origin = ev.origin;
    setTimeout(function () {
      if (!src || !src.postMessage) return;
      var st = remoteState();
      st.ok = ok;
      st.cmd = msg.cmd;
      try { src.postMessage(st, origin); } catch (e) { /* gone */ }
    }, 200);
  });

  setupMediaSession();
  refreshPageEls();
  renderFS();
  // the per-page module (add / settings / recaps) auto-ran its own
  // script on this full load; record which one is active so leaving
  // the page tears it down (see initPageModule / afterSwap).
  activePageModule = detectPageModule();
  // deep link: /#queue opens the queue sheet on load (the nav queue
  // item on pages without the player lands here).
  if (window.location.hash === '#queue') openSheet();
})();
