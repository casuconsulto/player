// station announcer server checks (dec 17 2026): state machine
// playing->announcing->crossfading->playing, queue-next intent,
// switch-complete advertisement, failure fallback, boundary
// announce, tts cache/ahead-generation, streamer segment splice.
// spec: docs/radio-stream.md. run: node --test tests/station-server.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const stationHandler = require(path.join(__dirname, '..', 'api/player/_station.js'));
const { createStation, sanitizeSpeech, announceText, escapeFliteText }
  = stationHandler._internals;
const R = require(path.join(__dirname, '..', 'api/player/_radio.js'))._internals;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeStation(over) {
  const calls = { tts: [], segment: [] };
  const st = createStation({
    capability: () => ({ ffmpeg: true, flite: true }),
    config: { leadInMs: 50, crossfadeMs: 200, duckGain: 0.3, voice: 'slt' },
    generateTts: async (text, voice) => {
      calls.tts.push({ text, voice });
      return { buffer: Buffer.alloc(3200, 7), durationS: 0.2 };
    },
    buildSegment: async (opts) => {
      calls.segment.push(opts);
      const frame = Buffer.alloc(417, 0xcc);
      frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90; frame[3] = 0x00;
      return {
        buffer: Buffer.concat(Array.from({ length: 20 }, () => frame)),
        durationS: 0.45,
      };
    },
    resolveAudio: async (t) => (t.track_id.startsWith('local:')
      ? null : { url: 'https://x/' + t.track_id + '.mp3', durationS: 180 }),
    ...(over || {}),
  });
  return { st, calls };
}

function heartbeat(over) {
  return {
    track_id: 'suno:a', title: 'A Song', artist: 'oz',
    is_playing: true, position: 30, duration: 180,
    started_at: new Date(Date.now() - 30000).toISOString(),
    last_seen: new Date().toISOString(),
    next_track_id: 'suno:b', next_title: 'B Song', next_artist: 'oz',
    repeat: 'off',
    ...(over || {}),
  };
}

test('speech sanitize + announce text + flite escaping', () => {
  assert.strictEqual(sanitizeSpeech('BAH DAH [official] (feat. x)'), 'bah dah');
  assert.strictEqual(announceText({ title: 'Song (Remix)', artist: 'OZ' }),
    'up next, Song by oz');
  assert.strictEqual(announceText({ title: 'Song', artist: '' }), 'up next, Song');
  assert.strictEqual(escapeFliteText("a:b,c'd"), "a\\:b\\,c\\'d");
});

test('queue-next: announcing -> crossfading -> playing, switch advertised', async () => {
  const { st, calls } = fakeStation();
  st.observe(heartbeat());
  await sleep(10);
  assert.strictEqual(calls.tts.length, 1, 'tts generated ahead from heartbeat next');
  assert.match(calls.tts[0].text, /up next, B Song by oz/);
  const r = await st.requestNext({
    next_track_id: 'suno:b', next_title: 'B Song', next_artist: 'oz',
    current_track_id: 'suno:a', reason: 'skip',
  });
  assert.strictEqual(r.status, 202);
  let snap = st.snapshot();
  assert.strictEqual(snap.phase, 'announcing');
  assert.strictEqual(snap.current.track_id, 'suno:a');
  assert.strictEqual(snap.next.track_id, 'suno:b');
  assert.ok(snap.switch_complete_at);
  assert.ok(snap.pending && snap.pending.intent_id);
  assert.strictEqual(snap.switch_id, 0);
  assert.strictEqual(calls.tts.length, 1, 'cached tts reused on skip');
  assert.strictEqual(calls.segment[0].duckGain, 0.3);
  const r2 = await st.requestNext({ next_track_id: 'suno:c' });
  assert.strictEqual(r2.status, 409, 'mid-transition intent refused');
  for (let i = 0; i < 60 && st.snapshot().phase !== 'crossfading'; i++) {
    await sleep(50);
  }
  snap = st.snapshot();
  assert.strictEqual(snap.phase, 'crossfading');
  assert.strictEqual(snap.current.track_id, 'suno:a');
  for (let i = 0; i < 60 && st.snapshot().phase !== 'playing'; i++) {
    await sleep(50);
  }
  snap = st.snapshot();
  assert.strictEqual(snap.phase, 'playing');
  assert.strictEqual(snap.current.track_id, 'suno:b');
  assert.strictEqual(snap.switch_id, 1);
  assert.strictEqual(snap.pending, null);
  assert.strictEqual(snap.last_switch.status, 'completed');
  assert.strictEqual(snap.next_position_s, 0.2);
  assert.ok(snap.radio_latency_ms >= 500);
  const eff = st.effectiveState(heartbeat(), Date.now());
  assert.strictEqual(eff.track_id, 'suno:b');
  assert.ok(eff.position >= 0.2);
});

test('action intents: next/prev/play-track resolution', async () => {
  const { st } = fakeStation();
  st.observe(heartbeat());
  let r = await st.requestNext({ action: 'next', origin: 'web' });
  assert.strictEqual(r.status, 202);
  assert.strictEqual(st.snapshot().next.track_id, 'suno:b');
  await sleep(700);
  assert.strictEqual(st.snapshot().current.track_id, 'suno:b');
  r = await st.requestNext({ action: 'prev', origin: 'desktop' });
  assert.strictEqual(r.status, 202);
  assert.strictEqual(st.snapshot().next.track_id, 'suno:a');
  await sleep(700);
  assert.strictEqual((await st.requestNext({ action: 'bogus' })).status, 400);
  assert.strictEqual((await st.requestNext({ action: 'play-track' })).status, 400);
});

test('action next with no known next is an honest 409', async () => {
  const { st } = fakeStation();
  st.observe(heartbeat({ next_track_id: null }));
  const r = await st.requestNext({ action: 'next' });
  assert.strictEqual(r.status, 409);
  assert.match(r.body.error, /next_track_id/);
});

test('failure fallback: no capability / unresolvable / build error', async () => {
  const noCap = createStation({ capability: () => ({ ffmpeg: false, flite: false }) });
  let r = await noCap.requestNext({ next_track_id: 'suno:b' });
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.body.fallback, 'local');
  assert.strictEqual(noCap.snapshot().announce.enabled, false);
  const { st } = fakeStation();
  st.observe(heartbeat());
  r = await st.requestNext({ next_track_id: 'local:deadbeef' });
  assert.strictEqual(r.status, 503);
  assert.strictEqual(r.body.fallback, 'local');
  const boom = fakeStation({ buildSegment: async () => { throw new Error('ffmpeg exit 1'); } });
  boom.st.observe(heartbeat());
  r = await boom.st.requestNext({ next_track_id: 'suno:b' });
  assert.strictEqual(r.status, 202);
  await sleep(50);
  const snap = boom.st.snapshot();
  assert.strictEqual(snap.phase, 'playing');
  assert.strictEqual(snap.current.track_id, 'suno:a');
  assert.strictEqual(snap.last_switch.status, 'failed');
  assert.match(snap.last_switch.error, /ffmpeg/);
});

test('boundary announce inside lead; repeat-one never', async () => {
  const { st } = fakeStation();
  st.observe(heartbeat({ position: 179.2 }));
  await sleep(30);
  assert.strictEqual(st.snapshot().phase, 'announcing');
  assert.strictEqual(st.snapshot().transition.reason, 'boundary');
  const rep = fakeStation();
  rep.st.observe(heartbeat({ position: 179.2, repeat: 'one' }));
  await sleep(30);
  assert.notStrictEqual(rep.st.snapshot().phase, 'announcing');
});

test('off-air / paused phases', async () => {
  const { st } = fakeStation();
  assert.strictEqual(st.snapshot().phase, 'off-air');
  st.observe(heartbeat({ is_playing: false }));
  assert.strictEqual(st.snapshot().phase, 'paused');
  st.observe(heartbeat());
  assert.strictEqual(st.snapshot().phase, 'playing');
  assert.ok(st.snapshot().current.position >= 30);
});

test('streamer splices transition segment then next track', async () => {
  const { st } = fakeStation();
  st.observe(heartbeat());
  const mk = (marker) => {
    const f = Buffer.alloc(417, marker);
    f[0] = 0xff; f[1] = 0xfb; f[2] = 0x90; f[3] = 0x00;
    return Buffer.concat(Array.from({ length: 200 }, () => f));
  };
  const files = { 'https://x/suno:a.mp3': mk(0xaa), 'https://x/suno:b.mp3': mk(0xbb) };
  const fetchImpl = async (url, opts) => {
    const data = files[url];
    if (!data) return new Response('nope', { status: 404 });
    if (opts && opts.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-length': String(data.length) } });
    }
    let start = 0;
    const range = opts && opts.headers && opts.headers.Range;
    if (range) start = Number(/bytes=(\d+)-/.exec(range)[1]) || 0;
    return new Response(data.subarray(start), {
      status: start ? 206 : 200,
      headers: { 'content-length': String(data.length - start) },
    });
  };
  const res = new EventEmitter();
  res.chunks = [];
  res.write = (b) => { res.chunks.push(Buffer.from(b)); return true; };
  res.bytes = () => Buffer.concat(res.chunks);
  const streamer = new R.RadioStreamer(res, {
    getState: async () => st.effectiveState(heartbeat(), Date.now()),
    getStation: () => st.internal(),
    resolveAudio: async (s) => ({ url: 'https://x/' + s.track_id + '.mp3', durationS: 180 }),
    fetchImpl, pollMs: 30, icy: false,
  });
  const run = streamer.run();
  for (let i = 0; i < 100 && !res.bytes().includes(0xaa); i++) await sleep(50);
  assert.ok(res.bytes().includes(0xaa), 'current flowing');
  const r = await st.requestNext({
    next_track_id: 'suno:b', next_title: 'B Song', next_artist: 'oz',
    current_track_id: 'suno:a', reason: 'skip',
  });
  assert.strictEqual(r.status, 202);
  for (let i = 0; i < 200
      && !(res.bytes().includes(0xcc) && res.bytes().includes(0xbb)); i++) {
    await sleep(50);
  }
  const bytes = res.bytes();
  assert.ok(bytes.includes(0xcc), 'announce segment spliced');
  assert.ok(bytes.indexOf(0xcc) > bytes.indexOf(0xaa));
  assert.ok(bytes.includes(0xbb), 'next track after segment');
  assert.ok(bytes.indexOf(0xbb) > bytes.indexOf(0xcc));
  res.emit('close');
  await Promise.race([run, sleep(3000)]);
});

test('real ffmpeg+flite tts (capability-gated)', async (t) => {
  const cap = stationHandler._internals.detectCapability();
  if (!cap.ffmpeg || !cap.flite) { t.skip('no ffmpeg/flite'); return; }
  const st = createStation({ config: { voice: 'slt' } });
  const tts = await st.ensureTts({ track_id: 'suno:real', title: 'Real Test', artist: 'oz' });
  assert.ok(tts.buffer.length > 4096);
  assert.ok(tts.durationS > 0.5 && tts.durationS < 15);
  assert.ok(R.findFrameSync(tts.buffer, 0) >= 0);
  const again = await st.ensureTts({ track_id: 'suno:real', title: 'Real Test', artist: 'oz' });
  assert.strictEqual(again.cached, true);
});

test('station queue + owned clock (oz dec 17 stream no-sound)', async () => {
  const { st } = fakeStation();
  st.observe(heartbeat({ is_playing: false, next_track_id: null }));
  // queue-add appends without switching
  let r = await st.requestNext({ action: 'queue-add',
    tracks: [{ track_id: 'sc:q1', title: 'Q1', artist: 'morbid' }] });
  assert.strictEqual(r.status, 202);
  assert.strictEqual(st.snapshot().queue_total, 1);
  assert.strictEqual(st.snapshot().current.track_id, 'suno:a');
  // playlist replaces queue, switches to first (play artist)
  r = await st.requestNext({ action: 'playlist', tracks: [
    { track_id: 'sc:h1', title: 'H1', artist: '888hgc', duration_s: 180 },
    { track_id: 'sc:h2', title: 'H2', artist: '888hgc', duration_s: 180 },
  ] });
  assert.strictEqual(r.status, 202);
  for (let i = 0; i < 80 && st.snapshot().current.track_id !== 'sc:h1'; i++) {
    await sleep(50);
  }
  const snap = st.snapshot();
  assert.strictEqual(snap.current.track_id, 'sc:h1');
  assert.strictEqual(snap.queue_total, 1, 'rest of playlist queued');
  assert.strictEqual(snap.next.track_id, 'sc:h2');
  assert.strictEqual(snap.owned, true);
  assert.strictEqual(snap.phase, 'playing',
    'owned clock plays despite paused heartbeat');
  assert.strictEqual(snap.is_playing, true);
  // streamer state is the station track, not stale heartbeat
  const eff = st.effectiveState(heartbeat({ is_playing: false }));
  assert.strictEqual(eff.track_id, 'sc:h1');
  assert.strictEqual(eff.is_playing, true);
  // next resolves from station queue
  r = await st.requestNext({ action: 'next' });
  assert.strictEqual(r.status, 202);
  for (let i = 0; i < 80 && st.snapshot().current.track_id !== 'sc:h2'; i++) {
    await sleep(50);
  }
  assert.strictEqual(st.snapshot().current.track_id, 'sc:h2');
  assert.strictEqual(st.snapshot().queue_total, 0);
});

test('queue adoption: queue-sync, clear, add/next no doubles (oz dec 17)', async () => {
  const { st } = fakeStation();
  st.observe(heartbeat());
  const tr = (id) => ({ track_id: id, title: id, artist: 'oz', duration_s: 180 });
  // standalone sync: history before index, queue after, next head
  let r = await st.requestNext({ action: 'queue-sync',
    queue_tracks: [tr('suno:x'), tr('suno:a'), tr('suno:b'), tr('suno:c')],
    queue_index: 1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  assert.strictEqual(r.body.synced, true);
  assert.deepStrictEqual(st._state.history.map((t) => t.track_id), ['suno:x']);
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id),
    ['suno:b', 'suno:c']);
  assert.strictEqual(st.snapshot().next.track_id, 'suno:b');
  assert.strictEqual(st.snapshot().current.track_id, 'suno:a',
    'sync does not switch');
  // queue-add carrying the full local queue: adoption replaces
  // append — added track appears once, not twice
  r = await st.requestNext({ action: 'queue-add',
    tracks: [tr('suno:d')],
    queue_tracks: [tr('suno:x'), tr('suno:a'), tr('suno:b'),
      tr('suno:c'), tr('suno:d')],
    queue_index: 1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id),
    ['suno:b', 'suno:c', 'suno:d']);
  // queue-next likewise: inserted track once, at the head
  r = await st.requestNext({ action: 'queue-next',
    tracks: [tr('suno:z')],
    queue_tracks: [tr('suno:x'), tr('suno:a'), tr('suno:z'),
      tr('suno:b'), tr('suno:c'), tr('suno:d')],
    queue_index: 1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id),
    ['suno:z', 'suno:b', 'suno:c', 'suno:d']);
  assert.strictEqual(st.snapshot().next.track_id, 'suno:z');
  // edit/clear: explicit short queue_tracks adopts (tail gone,
  // next null) — distinct from absent fields
  r = await st.requestNext({ action: 'queue-sync',
    queue_tracks: [tr('suno:x'), tr('suno:a')], queue_index: 1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  assert.strictEqual(st.snapshot().queue_total, 0);
  assert.strictEqual(st.snapshot().next, null);
  // explicit empty clear
  r = await st.requestNext({ action: 'queue-sync',
    queue_tracks: [], queue_index: -1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  assert.deepStrictEqual(st._state.history, []);
  assert.strictEqual(st.snapshot().queue_total, 0);
  // absent queue_tracks on queue-sync is a 400, not a clear
  r = await st.requestNext({ action: 'queue-sync' });
  assert.strictEqual(r.status, 400);
});

test('queue adoption: next/prev/jump/playlist carry local queue', async () => {
  const tr = (id) => ({ track_id: id, title: id, artist: 'oz', duration_s: 180 });
  const waitCurrent = async (st, id) => {
    for (let i = 0; i < 80
        && !(st.snapshot().current.track_id === id
          && st.snapshot().phase === 'playing'); i++) {
      await sleep(50);
    }
    assert.strictEqual(st.snapshot().current.track_id, id);
  };
  const { st } = fakeStation();
  st.observe(heartbeat());
  // next with queue_index at the target: tail + history adopted
  let r = await st.requestNext({ action: 'next',
    queue_tracks: [tr('suno:a'), tr('suno:b'), tr('suno:c'), tr('suno:d')],
    queue_index: 1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  await waitCurrent(st, 'suno:b');
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id),
    ['suno:c', 'suno:d']);
  assert.strictEqual(st.snapshot().next.track_id, 'suno:c');
  assert.deepStrictEqual(st._state.history.map((t) => t.track_id),
    ['suno:a'], 'from not doubled into adopted history');
  // prev back with the same local queue, index at target
  r = await st.requestNext({ action: 'prev',
    queue_tracks: [tr('suno:a'), tr('suno:b'), tr('suno:c'), tr('suno:d')],
    queue_index: 0 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  await waitCurrent(st, 'suno:a');
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id),
    ['suno:b', 'suno:c', 'suno:d']);
  // jump (play-track) whose queue_index points elsewhere: target
  // found in queue_tracks, adoption relative to it
  r = await st.requestNext({ action: 'play-track', track_id: 'suno:d',
    title: 'suno:d', artist: 'oz',
    queue_tracks: [tr('suno:a'), tr('suno:b'), tr('suno:c'), tr('suno:d')],
    queue_index: 0 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  await waitCurrent(st, 'suno:d');
  assert.strictEqual(st.snapshot().queue_total, 0);
  assert.strictEqual(st.snapshot().next, null, 'next is not self');
  assert.deepStrictEqual(st._state.history.map((t) => t.track_id),
    ['suno:a', 'suno:b', 'suno:c']);
  // playlist with queue_tracks (history before playlist head kept)
  r = await st.requestNext({ action: 'playlist',
    tracks: [tr('sc:p1'), tr('sc:p2')],
    queue_tracks: [tr('suno:d'), tr('sc:p1'), tr('sc:p2'), tr('sc:p3')],
    queue_index: 1 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  await waitCurrent(st, 'sc:p1');
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id),
    ['sc:p2', 'sc:p3']);
  // refused switch (unresolvable) does not adopt
  const before = st.snapshot().queue.map((t) => t.track_id);
  r = await st.requestNext({ action: 'play-track',
    track_id: 'local:deadbeef', title: 'x',
    queue_tracks: [tr('local:deadbeef'), tr('suno:q')], queue_index: 0 });
  assert.strictEqual(r.status, 503);
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id), before);
  // target absent from queue_tracks: queue_state ignored, switch
  // still happens with the station queue as it was
  r = await st.requestNext({ action: 'play-track', track_id: 'suno:b',
    title: 'suno:b', artist: 'oz',
    queue_tracks: [tr('suno:q'), tr('suno:r')], queue_index: 0 });
  assert.strictEqual(r.status, 202, JSON.stringify(r.body));
  await waitCurrent(st, 'suno:b');
  assert.deepStrictEqual(st.snapshot().queue.map((t) => t.track_id), before);
});

test('cleanTrack renames 888hgc -> hgc, ozmos -> ożmøs (oz dec 17/18)', () => {
  const { cleanTrack } = stationHandler._internals;
  assert.strictEqual(cleanTrack(
    { track_id: 'sc:h1', title: 'H1', artist: '888hgc' }).artist, 'hgc');
  assert.strictEqual(cleanTrack(
    { track_id: 'suno:981050a6-5a60-4a3f-9f2b-e8e70fd60a7b',
      title: 'on the m00n', artist: 'ozmos' }).artist, 'ożmøs');
  assert.strictEqual(cleanTrack(
    { track_id: 'suno:8248d9a4-0013-46dc-a96f-3a462e35ea88',
      title: 'on the m00n', artist: 'ożmøs' }).artist, 'ożmøs');
  assert.strictEqual(cleanTrack(
    { track_id: 'sc:m1', title: 'M1', artist: 'morbid' }).artist, 'morbid');
});
