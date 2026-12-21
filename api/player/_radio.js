// /player/radio.pls + /player/radio.mp3 — la.playa radio (stream mode).
// oz dec 16 2026 ~23:46-23:51 cst: stream mode is the default way to
// listen; the listener follows oz's now-playing position and track
// changes like a radio station. direct mode (pick a song) is the
// existing player. spec: docs/radio-stream.md.
//
// this handler runs in two places, like every player handler:
//   - api box (service/player-api.js): the real stream. long-lived
//     response, splices mp3s at track boundaries, paces bytes at the
//     track's average bitrate so "now" stays now.
//   - vercel (router.js): radio.pls works (it points at the api box);
//     radio.mp3 answers an honest 501 — a serverless function cannot
//     hold a radio stream open, and pretending otherwise would hand
//     listeners a stream that dies at the function timeout.
//
// public, no auth: oz's library and /now are already public; the
// stream is the same material at the same position /now advertises.
// concurrency is capped so a bot swarm can't pin the box.
//
// semantics (spec has the full contract):
//   - connect while oz plays: start at oz's effective position
//     (heartbeat position + elapsed since last_seen), frame-aligned.
//   - track change / big seek / repeat-one restart: splice — abort
//     the old upstream, start the new track at its position.
//   - oz pauses: hold. silence frames at pace, upstream left unread
//     (backpressure), resume continues where it left off. a seek or
//     track change during the pause splices instead.
//   - nothing playing / stale / local file / unresolvable audio:
//     silence loop, connection held. a 503 would tell radio clients
//     the station is dead and most won't retry; silence keeps the
//     dial tuned and music starts when oz does.
//   - one sample rate on the wire: 44100. silence frames and the
//     announcer segment are 44100, but suno/youtube library tracks
//     are 48000 — splicing raw frames mixed rates in one stream and
//     format-locking clients (the deck) played 48k frames at 44.1k:
//     slowed/pitched down ~8.1% (oz, dec 17 2026, via irc :music).
//     44100 tracks keep byte passthrough; anything else transcodes
//     through ffmpeg to 44100 stereo 192k, paced at output bps.
//     ffmpeg failure falls back to passthrough — wrong rate beats
//     silence. PLAYER_RADIO_NORMALIZE=0 disables normalization.
//   - icy metadata when the client asks (Icy-MetaData: 1): StreamTitle
//     interleaved every METAINT audio bytes. otherwise plain mp3 and
//     titles come from /now (the web player's readout does that).
'use strict';

const { spawn } = require('child_process');
const lib = require('./_lib');
const META = require('./_meta');
const stationHandler = require('./_station');
const station = stationHandler.station;

const STATION = 'la.playa radio';
const PROD_STREAM_URL = 'https://api.casuconsulto.click/player/radio.mp3';
const METAINT = 8192;
const POLL_MS = 2000;
const SEEK_TOLERANCE_S = 12;
const MAX_LISTENERS = 64;
const MAX_PER_IP = 8;
const SILENCE_BPS = 16000; // 128 kbps
const FALLBACK_BPS = 32000; // 256 kbps when size/duration unknown
const STREAM_RATE = 44100; // the one rate on the wire (see header)
const TRANSCODE_BPS = 24000; // 192 kbps ffmpeg output, pacing basis
const QUEUE_CAP = 128 * 1024; // passthrough queue backpressure cap
const REPLAY_CAP = 512 * 1024; // pre-output bytes kept for fallback
const ALIGN_WAIT_CAP = 128 * 1024; // max buffer to verify a frame sync

// ---- pure helpers (tests/radio.test.js) -------------------------------

function plsBody(streamUrl) {
  return '[playlist]\r\n'
    + 'NumberOfEntries=1\r\n'
    + 'File1=' + streamUrl + '\r\n'
    + 'Title1=' + STATION + '\r\n'
    + 'Length1=-1\r\n'
    + 'Version=2\r\n';
}

// where the PLS points. prod mount -> the canonical api url (fixed,
// never host-header derived: a spoofed Host must not poison a PLS
// someone saves). preview mount -> the preview stream, so preview
// actually previews. env override wins (local dev / tests).
function streamUrlFor(pathname) {
  if (process.env.PLAYER_RADIO_STREAM_URL) return process.env.PLAYER_RADIO_STREAM_URL;
  if (String(pathname || '').startsWith('/player-preview')) {
    return 'https://api.casuconsulto.click/player-preview/radio.mp3';
  }
  return PROD_STREAM_URL;
}

// oz's position right now, from a stored heartbeat state. playing:
// position advances with wall clock since last_seen. paused/stale:
// frozen at the heartbeat position. capped at duration when known.
function effectivePosition(state, nowMs) {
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

function isStale(state, nowMs) {
  if (!state || !state.track_id) return true;
  const lastSeen = Date.parse(state.last_seen || '');
  return !Number.isFinite(lastSeen) || (nowMs - lastSeen) > lib.NOW_STALE_MS;
}

// the splice decision, pure. current = what this listener is hearing
// ({ trackId, startedAt, expectedPos } | null for silence). state =
// oz's heartbeat state or null. returns { action, position }:
//   silence  — send silence (nothing/stale/paused-other-track)
//   hold     — oz paused the track we're on: silence, keep upstream
//   start    — (re)start state's track at position (new track, seek,
//              repeat-one restart, resume-after-silence)
//   continue — keep reading the current upstream
function decide(current, state, nowMs) {
  if (isStale(state, nowMs)) return { action: 'silence', position: 0 };
  const pos = effectivePosition(state, nowMs);
  if (!state.is_playing) {
    if (current && current.trackId === state.track_id) {
      return { action: 'hold', position: pos };
    }
    return { action: 'silence', position: pos };
  }
  if (!current || current.trackId !== state.track_id) {
    return { action: 'start', position: pos };
  }
  // same track: a new started_at with position reset is repeat-one
  // (or a restart); a position far from where our bytes say we are
  // is a seek. small drift is heartbeat/rounding noise — ride it.
  const restarted = state.started_at && current.startedAt
    && state.started_at !== current.startedAt
    && pos < current.expectedPos - SEEK_TOLERANCE_S;
  if (restarted || Math.abs(pos - current.expectedPos) > SEEK_TOLERANCE_S) {
    return { action: 'start', position: pos };
  }
  return { action: 'continue', position: pos };
}

// byte offset for a position, from file size + duration (average
// bitrate; vbr files land near, not exact — frame alignment below
// makes it clean, and the spec calls the sync approximate).
function byteOffset(size, durationS, positionS) {
  if (!size || !durationS || durationS <= 0) return 0;
  const off = Math.floor(size * Math.min(positionS, durationS) / durationS);
  return Math.max(0, Math.min(off, size - 1));
}

function bytesPerSecond(size, durationS) {
  if (!size || !durationS || durationS <= 0) return FALLBACK_BPS;
  const bps = size / durationS;
  // clamp: a bogus duration must not pace at a crawl or a flood
  return Math.min(64000, Math.max(8000, bps));
}

// first mp3 frame sync at/after `from`, or -1. sync = 11 set bits,
// layer != reserved, bitrate index not free/bad, sample rate ok.
function findFrameSync(buf, from) {
  for (let i = from || 0; i + 3 < buf.length; i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
    const layer = (buf[i + 1] >> 1) & 0x3;
    const bitrate = (buf[i + 2] >> 4) & 0xf;
    const rate = (buf[i + 2] >> 2) & 0x3;
    if (layer === 0 || bitrate === 0 || bitrate === 15 || rate === 3) continue;
    return i;
  }
  return -1;
}

// sample rate of the mp3 frame header at `offset`, or null when
// the header isn't a valid frame (no sync, reserved version/layer,
// free/bad bitrate, reserved rate index). version bits pick the
// rate table: 3=mpeg1, 2=mpeg2, 0=mpeg2.5 (1 is reserved).
const MP3_RATES = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};
function mp3FrameRate(buf, offset) {
  const i = offset || 0;
  if (!buf || i + 3 >= buf.length) return null;
  if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) return null;
  const version = (buf[i + 1] >> 3) & 0x3;
  const layer = (buf[i + 1] >> 1) & 0x3;
  const bitrate = (buf[i + 2] >> 4) & 0xf;
  const rateIdx = (buf[i + 2] >> 2) & 0x3;
  if (version === 1 || layer === 0 || bitrate === 0 || bitrate === 15
      || rateIdx === 3) return null;
  return MP3_RATES[version][rateIdx];
}

// layer III frame length in bytes for the header at `offset`, 0
// when not computable (invalid header, non-layer-III). used to
// verify a candidate sync is a real frame boundary — the next
// frame must sync exactly one frame later — before trusting its
// sample rate for the normalize decision; a sync pattern inside
// compressed frame data would otherwise pick the wrong rate.
const MP3_BITRATES_L3 = {
  3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  0: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
function mp3FrameLength(buf, offset) {
  const rate = mp3FrameRate(buf, offset);
  if (!rate) return 0;
  const i = offset || 0;
  const version = (buf[i + 1] >> 3) & 0x3;
  const layer = (buf[i + 1] >> 1) & 0x3;
  if (layer !== 1) return 0; // layer III only; others unverified
  const bitrateKbps = MP3_BITRATES_L3[version][(buf[i + 2] >> 4) & 0xf];
  if (!bitrateKbps) return 0;
  const padding = (buf[i + 2] >> 1) & 0x1;
  const coeff = version === 3 ? 144 : 72;
  return Math.floor(coeff * bitrateKbps * 1000 / rate) + padding;
}

// id3v2 tag length at buf start, 0 if none, -1 if header incomplete.
function id3v2Length(buf) {
  if (buf.length < 10) return -1;
  if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return 0; // 'ID3'
  const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14)
    | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  return 10 + size + ((buf[5] & 0x10) ? 10 : 0); // footer flag
}

// one second-ish of silence: MPEG1 Layer III 128kbps 44.1kHz frames
// (417 bytes, header ff fb 90 00) with zeroed bodies. decoders render
// these as silence; the frame cadence keeps players' clocks honest.
function silenceChunk(seconds) {
  const frame = Buffer.alloc(417);
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
  const frames = Math.max(1, Math.round((seconds || 1) * SILENCE_BPS / 417));
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

function icyTitle(state) {
  if (!state || isStale(state, Date.now())) return STATION + ' — off air';
  const t = [state.artist, state.title].filter(Boolean).join(' — ');
  if (!t) return STATION;
  return state.is_playing ? t : t + ' (paused)';
}

// icy metadata block: length byte (units of 16) + StreamTitle='...';
// zero-padded. quotes/semicolons/newlines stripped — they would break
// the block framing for strict parsers.
function icyBlock(title) {
  const clean = String(title || '').replace(/['";\r\n\0]/g, ' ').slice(0, 240);
  const body = Buffer.from("StreamTitle='" + clean + "';", 'utf8');
  const units = Math.ceil(body.length / 16);
  const out = Buffer.alloc(1 + units * 16);
  out[0] = units;
  body.copy(out, 1);
  return out;
}

// bounded single-consumer chunk queue between the upstream feeder
// and the paced writer. push() waits once buffered bytes pass
// QUEUE_CAP (that wait is the upstream backpressure in passthrough
// mode); pull() resolves the next chunk or null at end/stop. the
// consumer must retain the pull() promise it races against a tick
// — a resolved pull holds its chunk until observed.
class ChunkQueue {
  constructor() {
    this.items = [];
    this.bytes = 0;
    this.ended = false;
    this.stopped = false;
    this.pullWaiter = null;
    this.spaceWaiters = [];
  }

  async push(buf) {
    while (!this.stopped && !this.ended
        && this.bytes > QUEUE_CAP && this.items.length) {
      await new Promise((r) => this.spaceWaiters.push(r));
    }
    if (this.stopped || this.ended) return false;
    this.items.push(buf);
    this.bytes += buf.length;
    this.wakePull();
    return true;
  }

  pull() {
    if (this.items.length) {
      const buf = this.items.shift();
      this.bytes -= buf.length;
      this.wakeSpace();
      return Promise.resolve(buf);
    }
    if (this.ended || this.stopped) return Promise.resolve(null);
    return new Promise((r) => { this.pullWaiter = r; });
  }

  wakePull() {
    if (!this.pullWaiter) return;
    if (!this.items.length && !this.ended && !this.stopped) return;
    const r = this.pullWaiter;
    this.pullWaiter = null;
    if (this.items.length) {
      const buf = this.items.shift();
      this.bytes -= buf.length;
      this.wakeSpace();
      r(buf);
    } else r(null);
  }

  wakeSpace() {
    if (this.bytes > QUEUE_CAP && !this.stopped && !this.ended) return;
    const waiters = this.spaceWaiters;
    this.spaceWaiters = [];
    waiters.forEach((r) => r());
  }

  end() { this.ended = true; this.wakePull(); this.wakeSpace(); }
  stop() { this.stopped = true; this.wakePull(); this.wakeSpace(); }
}

// ---- the streamer ------------------------------------------------------
// one per listener. deps injectable for tests:
//   getState() -> heartbeat state | null
//   resolveAudio(state) -> { url, durationS } | null
//   fetchImpl(url, opts) -> Response (global fetch shape)
//   spawnImpl(cmd, args, opts) -> child process (ffmpeg transcode)
//   normalize: false disables sample-rate normalization
//   log(msg): transcode-fallback log line (default console.error)
//   pollMs, now() for pacing tests
class RadioStreamer {
  constructor(res, deps) {
    this.res = res;
    this.deps = deps;
    this.closed = false;
    this.current = null; // { trackId, startedAt, expectedPos, bps }
    this.title = STATION;
    this.icy = Boolean(deps.icy);
    this.sinceMeta = 0;
    this.nextWriteAt = 0;
    this.abort = null;
    this.playedTransitionId = null;
    // set by playTrack while a track is open: kills ffmpeg and
    // cancels the upstream reader so a disconnect never leaves a
    // transcoder running for a listener who is gone.
    this.activeTeardown = null;
    // a transcode failure disables normalization for this listener
    // session: the restart/fallback is passthrough, never a
    // spawn-fail-restart loop. reconnecting re-enables it.
    this.normalizeBroken = false;
    this.lastTranscodeError = null;
    res.on('close', () => this.close());
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.activeTeardown) {
      try { this.activeTeardown(); } catch (e) { /* gone */ }
    }
    if (this.abort) { try { this.abort.abort(); } catch (e) { /* gone */ } }
  }

  // write audio bytes paced at bps, interleaving icy blocks when on.
  // schedule-based: if we fall >2s behind (pause/hold/network), the
  // schedule resets instead of bursting to catch up.
  async writePaced(buf, bps) {
    let off = 0;
    const sliceMax = Math.max(1024, Math.floor(bps / 4));
    while (off < buf.length && !this.closed) {
      let n = Math.min(sliceMax, buf.length - off);
      if (this.icy) n = Math.min(n, METAINT - this.sinceMeta);
      const now = Date.now();
      if (this.nextWriteAt < now - 2000) this.nextWriteAt = now;
      const wait = this.nextWriteAt - now;
      if (wait > 0) await sleep(Math.min(wait, 500));
      if (this.closed) return;
      const slice = buf.subarray(off, off + n);
      if (!this.res.write(slice)) await this.drain();
      this.nextWriteAt = Math.max(this.nextWriteAt, Date.now())
        + (n / bps) * 1000;
      off += n;
      if (this.icy) {
        this.sinceMeta += n;
        if (this.sinceMeta >= METAINT) {
          this.sinceMeta = 0;
          if (!this.res.write(icyBlock(this.title))) await this.drain();
        }
      }
    }
  }

  drain() {
    return new Promise((resolve) => {
      if (this.closed) return resolve();
      const done = () => { cleanup(); resolve(); };
      const cleanup = () => {
        this.res.removeListener('drain', done);
        this.res.removeListener('close', done);
      };
      this.res.once('drain', done);
      this.res.once('close', done);
    });
  }

  // splice the shared announcer transition segment (dec 17 2026):
  // ducked current + tts voice + crossfading next, built once by
  // _station.js. join at the elapsed offset like joining radio
  // mid-song; after it, the next track continues at crossfade
  // position (it faded in over the crossfade window).
  async playTransition(tr) {
    this.playedTransitionId = tr.id;
    const elapsedS = Math.max(0, (Date.now() - tr.segmentReadyAtMs) / 1000);
    let off = Math.floor(elapsedS * stationHandler._internals.SEGMENT_BPS);
    if (off >= tr.segment.length) return;
    const aligned = findFrameSync(tr.segment, off);
    if (aligned === -1) return;
    off = aligned;
    this.title = 'up next — ' + [tr.to.artist, tr.to.title]
      .filter(Boolean).join(' — ');
    this.current = {
      trackId: tr.to.track_id,
      startedAt: new Date(tr.crossfadeStartAtMs).toISOString(),
      expectedPos: (tr.switchCompleteAtMs - tr.crossfadeStartAtMs) / 1000,
      bps: stationHandler._internals.SEGMENT_BPS,
    };
    await this.writePaced(tr.segment.subarray(off),
      stationHandler._internals.SEGMENT_BPS);
    // no upstream is open for the next track yet: clear current so
    // the decide loop starts it at the station-effective position
    // (crossfade offset + elapsed), instead of 'continue' forever.
    this.current = null;
  }

  stationTransition() {
    try {
      const getStation = this.deps.getStation
        || (() => station.internal());
      const internal = getStation();
      const tr = internal && internal.transition;
      if (tr && tr.segment && tr.id !== this.playedTransitionId
          && Date.now() < tr.switchCompleteAtMs) return tr;
    } catch (e) { /* passthrough fallback */ }
    return null;
  }

  async run() {
    while (!this.closed) {
      const tr = this.stationTransition();
      if (tr) {
        await this.playTransition(tr);
        continue;
      }
      let state = null;
      try { state = await this.deps.getState(); } catch (e) { state = null; }
      this.title = icyTitle(state);
      const d = decide(this.current, state, Date.now());
      if (d.action === 'silence' || d.action === 'hold') {
        if (d.action === 'silence') this.current = null;
        await this.writePaced(silenceChunk(1), SILENCE_BPS);
        continue;
      }
      if (d.action === 'start') {
        const t0 = Date.now();
        const ok = await this.playTrack(state, d.position);
        // EOF-instantly (position past duration, empty upstream)
        // must not hot-spin the decide loop (dec 17 2026).
        if (ok && Date.now() - t0 < 250 && !this.closed) await sleep(250);
        if (!ok && !this.closed) {
          // unresolvable/unfetchable audio (local file, dead url):
          // silence a beat and re-decide — never spin hot, never die.
          this.current = null;
          await this.writePaced(silenceChunk(1), SILENCE_BPS);
        }
        continue;
      }
      // 'continue' with no live upstream only happens if playTrack
      // returned on EOF mid-decision; loop re-decides.
      await sleep(100);
    }
  }

  // stream one track from positionS until EOF, track change, seek,
  // or disconnect. returns false if the track couldn't be opened.
  async playTrack(state, positionS) {
    const audio = await this.deps.resolveAudio(state).catch(() => null);
    if (!audio || !audio.url) return false;
    const fetchImpl = this.deps.fetchImpl || fetch;
    let size = 0;
    try {
      const head = await fetchImpl(audio.url, {
        method: 'HEAD', signal: AbortSignal.timeout(8000),
      });
      size = Number(head.headers.get('content-length')) || 0;
    } catch (e) { size = 0; }
    const durationS = audio.durationS || Number(state.duration) || 0;
    const bps = bytesPerSecond(size, durationS);
    const offset = byteOffset(size, durationS, positionS);

    this.abort = new AbortController();
    let resp;
    try {
      resp = await fetchImpl(audio.url, {
        headers: offset > 0 ? { Range: 'bytes=' + offset + '-' } : {},
        signal: this.abort.signal,
      });
    } catch (e) { return false; }
    if (!resp.ok || !resp.body) return false;
    // range ignored by upstream: skip the offset ourselves.
    let skip = (offset > 0 && resp.status === 200) ? offset : 0;

    this.current = {
      trackId: state.track_id,
      startedAt: state.started_at || null,
      expectedPos: positionS,
      bps,
    };
    this.title = icyTitle(state);

    const reader = resp.body.getReader();
    const pollMs = this.deps.pollMs || POLL_MS;
    const normalize = this.deps.normalize !== false
      && !this.normalizeBroken
      && process.env.PLAYER_RADIO_NORMALIZE !== '0';
    const log = this.deps.log || ((m) => console.error(m));
    const queue = new ChunkQueue();
    // shared feeder/writer state. the feeder owns the upstream
    // reader for the whole track; the writer pulls either the
    // passthrough queue (source-rate bytes, paced at source bps)
    // or ffmpeg stdout (44100 bytes, paced at TRANSCODE_BPS).
    // expectedPos always advances in output seconds, so decide()
    // seek/hold math is identical in both modes.
    const st = {
      stopped: false,
      mode: 'undecided', // -> 'passthrough' | 'transcode'
      proc: null, procFailed: false, procExited: false,
      sawOutput: false, stdinEndedAt: 0,
      replay: [], replayBytes: 0, replayPushed: false,
      stdoutIter: null, stdoutNext: null, stdoutDone: false,
    };
    let resolveMode; let resolveStdoutDone; let resolveStop;
    const modeReady = new Promise((r) => { resolveMode = r; });
    const stdoutDonePromise = new Promise((r) => { resolveStdoutDone = r; });
    const stopPromise = new Promise((r) => { resolveStop = r; });
    const setMode = (m) => {
      if (st.mode === 'undecided') { st.mode = m; resolveMode(m); }
    };

    // ffmpeg died (or never produced): kill it, mark normalization
    // broken for this session, and let the feeder fall back to
    // passthrough. never silence the station over a transcoder.
    const failTranscode = (reason) => {
      if (st.procFailed || st.stopped) return;
      st.procFailed = true;
      this.normalizeBroken = true;
      this.lastTranscodeError = String(reason || 'ffmpeg failed');
      log('[radio] transcode fallback to passthrough: '
        + this.lastTranscodeError);
      if (st.proc && !st.procExited) {
        try { st.proc.kill('SIGKILL'); } catch (e) { /* gone */ }
      }
    };

    // bytes fed to ffmpeg before its first output are kept so a
    // pre-output failure can replay them raw instead of losing the
    // track head. waits for stdout to end first: if output did
    // flow (buffered in the pipe when ffmpeg died), replaying
    // would duplicate it, so the replay is dropped instead.
    const pushReplay = async () => {
      if (st.replayPushed) return;
      st.replayPushed = true;
      await Promise.race([stdoutDonePromise, stopPromise]);
      const parts = st.replay;
      st.replay = []; st.replayBytes = 0;
      if (st.sawOutput || st.stopped) return;
      for (const p of parts) await queue.push(p);
    };

    const startTranscode = () => {
      const spawnImpl = this.deps.spawnImpl || spawn;
      const proc = spawnImpl(process.env.PLAYER_FFMPEG || 'ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'mp3', '-i', 'pipe:0',
        '-vn', '-ar', String(STREAM_RATE), '-ac', '2',
        // no id3/xing header: pure frames from byte 0, mid-stream
        '-f', 'mp3', '-b:a', '192k', '-write_xing', '0',
        '-id3v2_version', '0', '-flush_packets', '1', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
      st.proc = proc;
      let errTail = '';
      if (proc.stderr) {
        proc.stderr.on('data', (d) => { errTail = (errTail + d).slice(-500); });
        proc.stderr.on('error', () => {});
      }
      if (proc.stdin) {
        proc.stdin.on('error', () => {
          if (!st.stdinEndedAt) failTranscode('ffmpeg stdin error');
        });
      }
      if (proc.stdout) proc.stdout.on('error', () => {});
      proc.on('error', (e) => {
        st.procExited = true;
        failTranscode('ffmpeg spawn: ' + e.message);
      });
      proc.on('close', (code) => {
        st.procExited = true;
        if (st.stopped) return;
        if (!st.stdinEndedAt) {
          const tail = errTail.trim().split('\n').pop();
          failTranscode('ffmpeg exited ' + code + (tail ? ': ' + tail : ''));
        } else if (code !== 0 && code !== null) {
          // died flushing after upstream EOF: output already
          // drained or draining; just don't trust it next track.
          this.normalizeBroken = true;
          this.lastTranscodeError = 'ffmpeg exited ' + code + ' on flush';
          log('[radio] transcode fallback to passthrough: '
            + this.lastTranscodeError);
        }
      });
      st.stdoutIter = proc.stdout[Symbol.asyncIterator]();
    };

    // feed one chunk to ffmpeg, honoring stdin backpressure. the
    // drain wait also wakes on stdin error/close (ffmpeg death or
    // teardown destroying stdin) so the feeder never wedges.
    const writeStdin = async (buf) => {
      if (st.procFailed || st.stopped || !st.proc || !st.proc.stdin) {
        return false;
      }
      let ok;
      try { ok = st.proc.stdin.write(buf); } catch (e) {
        failTranscode('ffmpeg stdin write: ' + e.message);
        return false;
      }
      if (ok) return true;
      await new Promise((resolve) => {
        const done = () => { cleanup(); resolve(); };
        const cleanup = () => {
          st.proc.stdin.removeListener('drain', done);
          st.proc.stdin.removeListener('error', done);
          st.proc.stdin.removeListener('close', done);
        };
        st.proc.stdin.once('drain', done);
        st.proc.stdin.once('error', done);
        st.proc.stdin.once('close', done);
      });
      return !st.procFailed && !st.stopped;
    };

    // splice / disconnect / completion: stop the feeder, cancel
    // upstream, kill ffmpeg. SIGKILL: no state to flush, and a
    // wedged encoder must not outlive its listener. handlers stay
    // attached, so the child is reaped — no zombie.
    const teardown = () => {
      if (st.stopped) return;
      st.stopped = true;
      resolveStop();
      queue.stop();
      try {
        const p = reader.cancel();
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* gone */ }
      if (st.proc && !st.procExited) {
        try { st.proc.kill('SIGKILL'); } catch (e) { /* gone */ }
      }
      if (st.proc && st.proc.stdin && st.proc.stdin.destroy) {
        try { st.proc.stdin.destroy(); } catch (e) { /* gone */ }
      }
      setMode('passthrough'); // wake a writer waiting on the mode
    };
    this.activeTeardown = teardown;

    let lastPoll = Date.now();
    // splice/pause/seek check. returns 'leave' when this track is
    // done being what oz is playing (outer loop re-decides), else
    // 'continue'. hold (oz paused this track) waits inside, sending
    // silence, writer not pulling — backpressure reaches upstream
    // through the queue / ffmpeg pipes — until resume or splice.
    const pollCheck = async () => {
      if (Date.now() - lastPoll < pollMs) return 'continue';
      lastPoll = Date.now();
      // announcer segment ready: leave the passthrough track so the
      // outer loop splices duck+voice+crossfade (dec 17 2026).
      if (this.stationTransition()) return 'leave';
      let s2 = null;
      try { s2 = await this.deps.getState(); } catch (e) { s2 = null; }
      this.title = icyTitle(s2);
      const d = decide(this.current, s2, Date.now());
      if (d.action === 'hold') {
        while (!this.closed) {
          await this.writePaced(silenceChunk(1), SILENCE_BPS);
          let s3 = null;
          try { s3 = await this.deps.getState(); } catch (e) { s3 = null; }
          this.title = icyTitle(s3);
          const d3 = decide(this.current, s3, Date.now());
          if (d3.action === 'continue') { lastPoll = Date.now(); return 'continue'; }
          if (d3.action !== 'hold') {
            if (d3.action === 'silence') this.current = null;
            return 'leave';
          }
        }
        return 'leave';
      }
      if (d.action === 'start' || d.action === 'silence') {
        if (d.action === 'silence') this.current = null;
        return 'leave';
      }
      return 'continue';
    };

    // feeder: upstream reader -> queue (passthrough) or ffmpeg
    // stdin (transcode). decides the mode from the first verified
    // frame header's sample rate; on transcode failure it switches
    // to queueing raw bytes (replaying the head first if ffmpeg
    // never produced output).
    const feeder = (async () => {
      let pending = Buffer.alloc(0);
      let aligned = false;
      try {
        for (;;) {
          if (st.stopped) break;
          const { done, value } = await reader.read();
          if (done) break;
          let chunk = Buffer.from(value);
          if (skip > 0) {
            if (chunk.length <= skip) { skip -= chunk.length; continue; }
            chunk = chunk.subarray(skip);
            skip = 0;
          }
          if (!aligned) {
            pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            if (offset === 0) {
              // strip id3v2 (start of file); wait for enough bytes
              // to decide.
              const tag = id3v2Length(pending);
              if (tag === -1 && pending.length < 10) continue;
              if (tag > 0) {
                if (pending.length <= tag) { pending = Buffer.alloc(0); continue; }
                pending = pending.subarray(tag);
              }
            }
            // align to a frame sync (mid-file offset), verifying
            // the next frame syncs one frame later when enough
            // bytes are buffered: the rate decision rides on this
            // header, and a sync pattern inside frame data lies.
            let waitMore = false;
            for (;;) {
              const at = findFrameSync(pending, 0);
              if (at === -1) {
                pending = pending.subarray(Math.max(0, pending.length - 3));
                waitMore = true;
                break;
              }
              const frameLen = mp3FrameLength(pending, at);
              if (frameLen > 0 && pending.length < at + frameLen + 4
                  && pending.length < ALIGN_WAIT_CAP) {
                if (at > 0) pending = pending.subarray(at);
                waitMore = true;
                break;
              }
              if (frameLen > 0 && pending.length >= at + frameLen + 4
                  && findFrameSync(pending, at + frameLen) !== at + frameLen) {
                pending = pending.subarray(at + 1); // false sync
                continue;
              }
              pending = pending.subarray(at);
              break;
            }
            if (waitMore) continue;
            aligned = true;
            const rate = mp3FrameRate(pending, 0);
            if (normalize && rate && rate !== STREAM_RATE) {
              try {
                startTranscode();
                setMode('transcode');
              } catch (e) {
                if (st.proc && !st.procExited) {
                  try { st.proc.kill('SIGKILL'); } catch (e2) { /* gone */ }
                }
                st.proc = null;
                this.normalizeBroken = true;
                this.lastTranscodeError = 'ffmpeg spawn: ' + e.message;
                log('[radio] transcode fallback to passthrough: '
                  + this.lastTranscodeError);
                setMode('passthrough');
              }
            } else {
              setMode('passthrough');
            }
            if (st.mode === 'transcode') {
              st.replay = [pending];
              st.replayBytes = pending.length;
              if (!st.procFailed) await writeStdin(pending);
              if (st.procFailed) await pushReplay();
            } else {
              await queue.push(pending);
            }
            pending = Buffer.alloc(0);
            continue;
          }
          if (st.mode === 'transcode' && !st.procFailed) {
            if (st.sawOutput) {
              if (st.replay.length) { st.replay = []; st.replayBytes = 0; }
            } else {
              st.replay.push(chunk);
              st.replayBytes += chunk.length;
              if (st.replayBytes > REPLAY_CAP) {
                failTranscode('ffmpeg produced no output');
                await pushReplay();
                continue;
              }
            }
            await writeStdin(chunk);
            if (st.procFailed && !st.sawOutput) await pushReplay();
          } else if (st.mode === 'transcode') {
            // ffmpeg failed: raw passthrough for the rest of the
            // track (replay head first if it never produced).
            if (!st.sawOutput) await pushReplay();
            await queue.push(chunk);
          } else {
            await queue.push(chunk);
          }
        }
      } catch (e) {
        // upstream died mid-track (or our own cancel on teardown):
        // the writer drains what is buffered, sees queue EOF, and
        // the outer loop re-decides — restart near the live
        // position rather than from the top.
      } finally {
        if (!aligned && pending.length && !st.stopped) {
          // EOF before a verified frame (tiny/odd file): pass what
          // syncs rather than dropping the track entirely.
          const at = findFrameSync(pending, 0);
          if (at !== -1) {
            setMode('passthrough');
            await queue.push(pending.subarray(at));
          }
        }
        setMode('passthrough');
        if (st.mode === 'transcode' && st.proc && !st.procFailed
            && !st.stopped) {
          st.stdinEndedAt = Date.now();
          try { st.proc.stdin.end(); } catch (e) { /* gone */ }
        }
        if (st.procFailed && !st.sawOutput && !st.stopped) {
          await pushReplay();
        }
        queue.end();
      }
    })().catch(() => {});

    // writer: pull output chunks, write paced, poll between
    // slices. pulls race a poll tick so a splice/hold is honored
    // even while upstream or ffmpeg is stalled; the raced pull
    // promise is retained across ticks (it holds its chunk).
    let queuePull = null;
    try {
      for (;;) {
        if (this.closed) { teardown(); return true; }
        if (await pollCheck() === 'leave') { teardown(); return true; }
        if (st.mode === 'transcode' && st.stdinEndedAt && !st.stdoutDone
            && Date.now() - st.stdinEndedAt > 10000) {
          failTranscode('ffmpeg flush timeout');
        }
        if (st.mode === 'undecided') {
          await Promise.race([modeReady, sleep(pollMs)]);
          continue;
        }
        let chunk = null;
        let chunkBps = bps;
        if (st.mode === 'transcode' && !st.stdoutDone) {
          if (!st.stdoutNext) {
            st.stdoutNext = st.stdoutIter.next().then(
              (r) => ({ done: Boolean(r.done), value: r.value }),
              () => ({ done: true, value: null }));
          }
          const r = await Promise.race([
            st.stdoutNext, sleep(pollMs).then(() => null),
          ]);
          if (r === null) continue; // tick: re-poll
          st.stdoutNext = null;
          if (r.done) {
            st.stdoutDone = true;
            resolveStdoutDone();
            continue; // fallback queue / EOF next iteration
          }
          st.sawOutput = true;
          chunk = Buffer.from(r.value);
          chunkBps = TRANSCODE_BPS;
        } else {
          if (!queuePull) queuePull = queue.pull();
          const r = await Promise.race([
            queuePull, sleep(pollMs).then(() => undefined),
          ]);
          if (r === undefined) continue; // tick: re-poll
          queuePull = null;
          if (r === null) break; // EOF: track over / upstream gone
          chunk = r;
          chunkBps = bps;
        }
        // write in <=0.5s slices, polling between them: a chunk can
        // be a minute of audio, and a skip must splice within a
        // poll interval, not at the chunk boundary.
        let out = chunk;
        while (out.length && !this.closed) {
          const n = Math.min(out.length,
            Math.max(1024, Math.floor(chunkBps / 2)));
          const slice = out.subarray(0, n);
          out = out.subarray(n);
          await this.writePaced(slice, chunkBps);
          if (this.current) {
            this.current.expectedPos += n / chunkBps;
            this.current.bps = chunkBps;
          }
          if (out.length && await pollCheck() === 'leave') {
            teardown();
            return true;
          }
        }
      }
    } catch (e) {
      if (!this.closed) this.current = null;
      teardown();
      return true;
    } finally {
      teardown();
      if (this.activeTeardown === teardown) this.activeTeardown = null;
      // feeder settles once reader/stdin/queue are torn down; the
      // race is a belt against a wedged upstream read.
      await Promise.race([feeder, sleep(1000)]);
    }
    // natural EOF: track over. clear current so the next decision
    // starts whatever oz moved to (or silence between tracks).
    this.current = null;
    return true;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- state + audio resolution -------------------------------------------

async function getOzState() {
  if (!lib.kvConfigured()) return null;
  const raw = await lib.kv('GET', lib.NOW_OZ_KEY);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    if (!state || typeof state.track_id !== 'string') return null;
    // station folds the heartbeat in (next-track tts ahead-gen,
    // boundary announce) and may override it while a switch is
    // completing and the controller display has not caught up yet.
    try {
      station.observe(state);
      station.snapshot(); // lazy-complete a finished switch
      return station.effectiveState(state, Date.now());
    } catch (e) { return state; }
  } catch (e) { return null; }
}

async function resolveAudio(state) {
  const meta = META[state.track_id];
  if (meta && meta.audio_url) {
    return {
      url: meta.audio_url,
      durationS: meta.duration_ms ? meta.duration_ms / 1000 : 0,
    };
  }
  // live-merged track newer than baked _meta: the merged library
  // knows its audio_url. local: tracks never resolve — the file
  // never left oz's device, so radio is silent for that track.
  try {
    const ssr = require('./_ssr');
    const library = await ssr.getLibrary();
    const t = library.byId.get(state.track_id);
    if (t && t.audio_url) {
      return { url: t.audio_url, durationS: t.duration_ms ? t.duration_ms / 1000 : 0 };
    }
  } catch (e) { /* silence */ }
  return null;
}

// ---- http handler ---------------------------------------------------------

let listeners = 0;
const perIp = new Map();

const handler = async (req, res) => {
  const pathname = (() => {
    try { return new URL(req.url || '/', 'http://localhost').pathname; }
    catch (e) { return ''; }
  })();
  const isPls = pathname.endsWith('radio.pls')
    || (req.query && req.query.sub === 'pls');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (isPls) {
    res.setHeader('Content-Type', 'audio/x-scpls; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'inline; filename="la.playa-radio.pls"');
    return res.status(200).send(req.method === 'HEAD' ? '' : plsBody(streamUrlFor(pathname)));
  }
  // radio.mp3
  if (process.env.VERCEL) {
    // honest 501: serverless can't hold the stream. the pls (and
    // this body) point at the api box, where radio actually lives.
    return lib.sendJson(res, 501, {
      ok: false,
      error: 'radio stream lives on the api box, not vercel',
      stream_url: PROD_STREAM_URL,
      pls_url: 'https://api.casuconsulto.click/player/radio.pls',
    });
  }
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || 'unknown';
  if (listeners >= MAX_LISTENERS || (perIp.get(ip) || 0) >= MAX_PER_IP) {
    return lib.sendError(res, 503, 'radio full — too many listeners');
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('icy-name', STATION);
  res.setHeader('icy-description', 'what oz is playing, live');
  const icy = String(req.headers['icy-metadata'] || '') === '1';
  if (icy) res.setHeader('icy-metaint', String(METAINT));
  if (req.method === 'HEAD') return res.status(200).send('');
  // long-lived: no socket timeout may reap a listener mid-song.
  if (req.socket && req.socket.setTimeout) req.socket.setTimeout(0);
  if (res.setTimeout) res.setTimeout(0);
  res.statusCode = 200;
  if (res.flushHeaders) res.flushHeaders();

  listeners += 1;
  perIp.set(ip, (perIp.get(ip) || 0) + 1);
  const streamer = new RadioStreamer(res, {
    getState: getOzState,
    resolveAudio,
    icy,
    pollMs: station.enabled() ? 500 : POLL_MS,
  });
  try {
    await streamer.run();
  } finally {
    listeners -= 1;
    const n = (perIp.get(ip) || 1) - 1;
    if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
    try { res.end(); } catch (e) { /* gone */ }
  }
};

handler._internals = {
  plsBody, streamUrlFor, effectivePosition, isStale, decide,
  byteOffset, bytesPerSecond, findFrameSync, mp3FrameRate,
  mp3FrameLength, id3v2Length,
  silenceChunk, icyBlock, icyTitle, RadioStreamer,
  METAINT, SILENCE_BPS, STREAM_RATE, TRANSCODE_BPS,
  listenerCount: () => listeners,
};

module.exports = handler;
