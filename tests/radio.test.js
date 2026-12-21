// radio stream checks (dec 16 2026): pls shape, splice decision,
// frame alignment, icy blocks, and the streamer end-to-end against
// fake upstreams (splice on track change, silence off-air, hold on
// pause). sample-rate normalization (dec 17 2026): header rate
// parsing, ffmpeg transcode path via stub spawn, passthrough
// fallback on ffmpeg failure, kill switch. spec:
// docs/radio-stream.md. run:
//   node --test tests/radio.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');

const handler = require(path.join(__dirname, '..', 'api/player/_radio.js'));
const R = handler._internals;

const NOW = Date.parse('2026-12-17T06:00:00Z');
function state(over) {
  return {
    track_id: 'suno:a', title: 'A Song', artist: 'oz',
    is_playing: true, position: 30, duration: 180,
    started_at: '2026-12-17T05:59:30Z',
    last_seen: new Date(NOW).toISOString(),
    ...(over || {}),
  };
}

// ---- pls -----------------------------------------------------------------

test('pls v2 exact shape, prod file url', () => {
  const body = R.plsBody(R.streamUrlFor('/player/radio.pls'));
  assert.strictEqual(body,
    '[playlist]\r\nNumberOfEntries=1\r\n'
    + 'File1=https://api.casuconsulto.click/player/radio.mp3\r\n'
    + 'Title1=la.playa radio\r\nLength1=-1\r\nVersion=2\r\n');
  assert.ok(R.streamUrlFor('/player-preview/radio.pls')
    .includes('/player-preview/radio.mp3'), 'preview points at preview');
});

test('handler serves pls; vercel mp3 is honest 501', async () => {
  const mkRes = () => ({
    headers: {}, statusCode: 0, body: '',
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    json(o) { this.body = JSON.stringify(o); return this; },
  });
  let res = mkRes();
  await handler({ method: 'GET', url: '/player/radio.pls', headers: {}, query: {} }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.match(res.headers['Content-Type'], /audio\/x-scpls/);
  assert.match(res.body, /File1=https:\/\/api\.casuconsulto\.click\/player\/radio\.mp3/);

  process.env.VERCEL = '1';
  try {
    res = mkRes();
    await handler({ method: 'GET', url: '/api/player/radio.mp3', headers: {}, query: { sub: 'mp3' } }, res);
    assert.strictEqual(res.statusCode, 501);
    assert.match(res.body, /api\.casuconsulto\.click\/player\/radio\.mp3/);
  } finally { delete process.env.VERCEL; }
});

// ---- position + decision ---------------------------------------------------

test('effectivePosition advances while playing, frozen paused, capped', () => {
  assert.strictEqual(R.effectivePosition(state(), NOW + 10000), 40);
  assert.strictEqual(
    R.effectivePosition(state({ is_playing: false }), NOW + 10000), 30);
  assert.strictEqual(R.effectivePosition(state(), NOW + 999000), 180);
});

test('decide: silence off-air, hold paused, start new, continue, seek', () => {
  const cur = { trackId: 'suno:a', startedAt: state().started_at, expectedPos: 30 };
  assert.strictEqual(R.decide(cur, null, NOW).action, 'silence');
  assert.strictEqual(R.decide(cur,
    state({ last_seen: new Date(NOW - 200000).toISOString() }), NOW).action,
    'silence', 'stale');
  assert.strictEqual(R.decide(cur, state({ is_playing: false }), NOW).action, 'hold');
  assert.strictEqual(R.decide(null, state({ is_playing: false }), NOW).action,
    'silence', 'connect while paused: silence until resume');
  assert.strictEqual(R.decide(null, state(), NOW).action, 'start');
  assert.strictEqual(R.decide(cur, state({ track_id: 'suno:b' }), NOW).action, 'start');
  assert.strictEqual(R.decide(cur, state(), NOW).action, 'continue');
  assert.strictEqual(R.decide(cur, state({ position: 90 }), NOW).action,
    'start', 'big seek splices');
  assert.strictEqual(R.decide(
    { ...cur, expectedPos: 170 },
    state({ position: 2, started_at: '2026-12-17T06:00:00Z' }), NOW).action,
    'start', 'repeat-one restart splices');
});

// ---- byte math + frames ----------------------------------------------------

test('byteOffset / bytesPerSecond clamps', () => {
  assert.strictEqual(R.byteOffset(1000, 100, 50), 500);
  assert.strictEqual(R.byteOffset(1000, 100, 999), 999);
  assert.strictEqual(R.byteOffset(0, 100, 50), 0);
  assert.strictEqual(R.bytesPerSecond(32000 * 100, 100), 32000);
  assert.strictEqual(R.bytesPerSecond(100, 10000), 8000, 'floor');
  assert.strictEqual(R.bytesPerSecond(10 ** 9, 10), 64000, 'ceiling');
});

test('findFrameSync + id3v2Length', () => {
  const buf = Buffer.concat([
    Buffer.from([0x00, 0xff, 0x00]), // false syncs
    Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3]),
  ]);
  assert.strictEqual(R.findFrameSync(buf, 0), 3);
  assert.strictEqual(R.findFrameSync(Buffer.from([1, 2, 3, 4]), 0), -1);
  const tag = Buffer.alloc(10 + 20);
  tag.write('ID3', 0); tag[8] = 0; tag[9] = 20;
  assert.strictEqual(R.id3v2Length(tag), 30);
  assert.strictEqual(R.id3v2Length(Buffer.from([0xff, 0xfb, 0x90, 0, 0, 0, 0, 0, 0, 0])), 0);
  assert.strictEqual(R.id3v2Length(Buffer.from('ID3')), -1);
});

test('mp3FrameRate: mpeg1/2/2.5 tables, invalid headers', () => {
  const hdr = (b1, b2) => Buffer.from([0xff, b1, b2, 0x00]);
  // mpeg1 layer III (0xfb), bitrate idx 9: rate idx 0/1/2
  assert.strictEqual(R.mp3FrameRate(hdr(0xfb, 0x90)), 44100);
  assert.strictEqual(R.mp3FrameRate(hdr(0xfb, 0x94)), 48000);
  assert.strictEqual(R.mp3FrameRate(hdr(0xfb, 0x98)), 32000);
  // mpeg2 layer III (0xf3), bitrate idx 8
  assert.strictEqual(R.mp3FrameRate(hdr(0xf3, 0x80)), 22050);
  assert.strictEqual(R.mp3FrameRate(hdr(0xf3, 0x84)), 24000);
  assert.strictEqual(R.mp3FrameRate(hdr(0xf3, 0x88)), 16000);
  // mpeg2.5 layer III (0xe3)
  assert.strictEqual(R.mp3FrameRate(hdr(0xe3, 0x80)), 11025);
  assert.strictEqual(R.mp3FrameRate(hdr(0xe3, 0x84)), 12000);
  assert.strictEqual(R.mp3FrameRate(hdr(0xe3, 0x88)), 8000);
  // invalid: reserved rate idx, reserved version, no sync, short
  assert.strictEqual(R.mp3FrameRate(hdr(0xfb, 0x9c)), null);
  assert.strictEqual(R.mp3FrameRate(hdr(0xeb, 0x90)), null);
  assert.strictEqual(R.mp3FrameRate(Buffer.from([0x00, 0xfb, 0x90, 0])), null);
  assert.strictEqual(R.mp3FrameRate(Buffer.from([0xff, 0xfb, 0x90])), null);
  assert.strictEqual(R.mp3FrameRate(null), null);
  // offset form
  const buf = Buffer.concat([Buffer.from([1, 2, 3]), hdr(0xfb, 0x94)]);
  assert.strictEqual(R.mp3FrameRate(buf, 3), 48000);
  // frame lengths: 128k layer III at 44.1k / 48k, 64k mpeg2
  assert.strictEqual(R.mp3FrameLength(hdr(0xfb, 0x90)), 417);
  assert.strictEqual(R.mp3FrameLength(hdr(0xfb, 0x94)), 384);
  assert.strictEqual(R.mp3FrameLength(hdr(0xf3, 0x80)), 208);
  assert.strictEqual(R.mp3FrameLength(hdr(0xfb, 0x9c)), 0);
});

test('silence frames + icy block framing', () => {
  const s = R.silenceChunk(1);
  assert.strictEqual(s.length % 417, 0);
  assert.deepStrictEqual([...s.subarray(0, 4)], [0xff, 0xfb, 0x90, 0x00]);
  const block = R.icyBlock("oz — it's; a\nsong");
  assert.strictEqual(block.length, 1 + block[0] * 16);
  assert.match(block.toString('utf8'), /StreamTitle='oz — it s  a song';/);
  assert.strictEqual(R.icyTitle(null), 'la.playa radio — off air');
});

// ---- streamer integration (fake upstream) ----------------------------------

// fake mp3: frames whose bodies carry a marker byte per track.
// headerByte2 picks bitrate+rate: 0x90 = 128k 44100 (default),
// 0x94 = 128k 48000. frame size follows the header (417 / 384) —
// alignment verification checks the next frame syncs exactly one
// frame later, like a real file.
function fakeMp3(marker, frames, headerByte2) {
  const b2 = headerByte2 || 0x90;
  const frameLen = R.mp3FrameLength(Buffer.from([0xff, 0xfb, b2, 0x00])) || 417;
  const parts = [];
  for (let i = 0; i < frames; i++) {
    const f = Buffer.alloc(frameLen, marker);
    f[0] = 0xff; f[1] = 0xfb; f[2] = b2; f[3] = 0x00;
    parts.push(f);
  }
  return Buffer.concat(parts);
}
function fakeFetch(files) {
  return async (url, opts) => {
    const data = files[url];
    if (!data) return new Response('nope', { status: 404 });
    if (opts && opts.method === 'HEAD') {
      return new Response(null, {
        status: 200, headers: { 'content-length': String(data.length) },
      });
    }
    let start = 0;
    const range = opts && opts.headers && opts.headers.Range;
    if (range) start = Number(/bytes=(\d+)-/.exec(range)[1]) || 0;
    return new Response(data.subarray(start), {
      status: start ? 206 : 200,
      headers: { 'content-length': String(data.length - start) },
    });
  };
}
function fakeRes() {
  const res = new EventEmitter();
  res.chunks = [];
  res.write = (b) => { res.chunks.push(Buffer.from(b)); return true; };
  res.bytes = () => Buffer.concat(res.chunks);
  return res;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('streamer splices on track change, holds silence on pause', async () => {
  const files = {
    'https://x/a.mp3': fakeMp3(0xaa, 60),
    'https://x/b.mp3': fakeMp3(0xbb, 60),
  };
  let cur = state({ track_id: 'suno:a', position: 0, duration: 2,
    last_seen: new Date().toISOString() });
  const res = fakeRes();
  const streamer = new R.RadioStreamer(res, {
    getState: async () => ({ ...cur, last_seen: new Date().toISOString() }),
    resolveAudio: async (s) => ({
      url: s.track_id === 'suno:a' ? 'https://x/a.mp3' : 'https://x/b.mp3',
      durationS: 2,
    }),
    fetchImpl: fakeFetch(files),
    pollMs: 50,
    icy: false,
  });
  const run = streamer.run();
  await sleep(400);
  assert.ok(res.bytes().includes(0xaa), 'track a flowing');
  // oz skips to b
  cur = state({ track_id: 'suno:b', title: 'B', position: 0, duration: 2,
    started_at: new Date().toISOString() });
  await sleep(600);
  const afterSkip = res.bytes();
  assert.ok(afterSkip.includes(0xbb), 'spliced to track b');
  assert.ok(afterSkip.indexOf(0xbb) > afterSkip.indexOf(0xaa), 'b after a');
  // oz pauses: silence frames (zeroed bodies) appear, b stops growing
  cur = { ...cur, is_playing: false, position: 1 };
  const bCount = () => res.bytes().filter((x) => x === 0xbb).length;
  await sleep(300);
  const bAtPause = bCount();
  await sleep(700);
  assert.strictEqual(bCount(), bAtPause, 'no b bytes while paused');
  res.emit('close');
  await run;
});

test('streamer off-air is silence; icy title interleaves', async () => {
  const res = fakeRes();
  const streamer = new R.RadioStreamer(res, {
    getState: async () => null,
    resolveAudio: async () => null,
    fetchImpl: fakeFetch({}),
    pollMs: 50,
    icy: true,
  });
  const run = streamer.run();
  try {
    await sleep(1200);
    const out = res.bytes();
    assert.ok(out.length > R.METAINT, 'bytes flow while off air');
    assert.ok(out.includes(Buffer.from("StreamTitle='la.playa radio — off air';")),
      'icy off-air title present');
  } finally {
    res.emit('close');
    await run;
  }
});

// ---- sample-rate normalization (dec 17 2026) ------------------------------
// stub ffmpeg: rewrites frame headers to 44100 and marker 0xaa ->
// 0xcc, so transcoded bytes are distinguishable from passthrough.
// fail mode: spawn error before any output (missing ffmpeg).
function stubFfmpeg(calls, opts) {
  return (cmd, args) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.stdin.destroy();
      proc.stdout.end();
      proc.emit('close', null);
      return true;
    };
    calls.push({ cmd, args, proc });
    if (opts && opts.fail) {
      process.nextTick(() => {
        proc.emit('error', new Error('spawn ffmpeg ENOENT'));
        proc.stdout.end();
      });
    } else {
      proc.stdin.on('data', (d) => {
        const out = Buffer.from(d);
        for (let i = 0; i + 3 < out.length; i++) {
          if (out[i] === 0xff && out[i + 1] === 0xfb) out[i + 2] = 0x90;
        }
        for (let i = 0; i < out.length; i++) {
          if (out[i] === 0xaa) out[i] = 0xcc;
        }
        proc.stdout.write(out);
      });
      proc.stdin.on('end', () => proc.stdout.end());
    }
    return proc;
  };
}

test('streamer transcodes 48k to 44.1k, holds, splices, kills ffmpeg', async () => {
  const files = {
    'https://x/a48.mp3': fakeMp3(0xaa, 240, 0x94), // 48000hz, ~3.8s out
    'https://x/b44.mp3': fakeMp3(0xbb, 60, 0x90), // 44100hz
  };
  const calls = [];
  let cur = state({ track_id: 'suno:a', position: 0, duration: 30,
    last_seen: new Date().toISOString() });
  const res = fakeRes();
  const streamer = new R.RadioStreamer(res, {
    getState: async () => ({ ...cur, last_seen: new Date().toISOString() }),
    resolveAudio: async (s) => (s.track_id === 'suno:a'
      // durationS 0.5 makes source bps hit the 64k clamp: output
      // pacing at TRANSCODE_BPS (24k) is then distinguishable
      ? { url: 'https://x/a48.mp3', durationS: 0.5 }
      : { url: 'https://x/b44.mp3', durationS: 2 }),
    fetchImpl: fakeFetch(files),
    spawnImpl: stubFfmpeg(calls),
    log: () => {},
    pollMs: 50,
    icy: false,
  });
  const run = streamer.run();
  try {
    await sleep(450);
    let out = res.bytes();
    assert.strictEqual(calls.length, 1, 'ffmpeg spawned for 48k track');
    assert.ok(calls[0].args.includes('44100'), 'output rate 44100');
    assert.ok(calls[0].args.includes('192k'), 'output bitrate 192k');
    assert.ok(out.includes(0xcc), 'transcoded bytes flowing');
    assert.ok(!out.includes(0xaa), 'no raw 48k bytes on the wire');
    assert.deepStrictEqual([...out.subarray(0, 4)], [0xff, 0xfb, 0x90, 0x00],
      'first frame header is 44100');
    assert.ok(out.length > 6000 && out.length < 18000,
      'paced at output bps 24000, not source bps: ' + out.length);
    assert.ok(streamer.current && streamer.current.expectedPos > 0
      && streamer.current.expectedPos <= out.length / R.TRANSCODE_BPS + 0.05,
      'expectedPos advances in output seconds');
    // oz pauses: hold — silence, transcoded bytes stop growing
    cur = { ...cur, is_playing: false, position: 0.4 };
    await sleep(400);
    const ccCount = () => res.bytes().filter((x) => x === 0xcc).length;
    const ccAtPause = ccCount();
    await sleep(800);
    assert.strictEqual(ccCount(), ccAtPause, 'no transcoded bytes while paused');
    assert.ok(res.bytes().includes(0x00), 'silence frames during hold');
    // resume, then skip to a 44.1k track: splice kills ffmpeg,
    // passthrough needs no new spawn
    cur = { ...cur, is_playing: true, position: 0.4 };
    await sleep(700);
    assert.ok(ccCount() > ccAtPause, 'transcode resumes after hold');
    cur = state({ track_id: 'suno:b', title: 'B', position: 0, duration: 30,
      started_at: new Date().toISOString() });
    await sleep(700);
    out = res.bytes();
    assert.ok(out.includes(0xbb), 'spliced to 44.1k track b');
    assert.ok(calls[0].proc.killed, 'ffmpeg killed on splice');
    assert.strictEqual(calls.length, 1, 'no ffmpeg for 44100 track');
  } finally {
    res.emit('close');
    await run;
  }
});

test('ffmpeg failure falls back to passthrough, never silence', async () => {
  const files = { 'https://x/a48.mp3': fakeMp3(0xaa, 60, 0x94) };
  const calls = [];
  const logs = [];
  const cur = state({ track_id: 'suno:a', position: 0, duration: 30,
    last_seen: new Date().toISOString() });
  const res = fakeRes();
  const streamer = new R.RadioStreamer(res, {
    getState: async () => ({ ...cur, last_seen: new Date().toISOString() }),
    resolveAudio: async () => ({ url: 'https://x/a48.mp3', durationS: 2 }),
    fetchImpl: fakeFetch(files),
    spawnImpl: stubFfmpeg(calls, { fail: true }),
    log: (m) => logs.push(m),
    pollMs: 50,
    icy: false,
  });
  const run = streamer.run();
  try {
    await sleep(700);
    const out = res.bytes();
    assert.strictEqual(calls.length, 1, 'ffmpeg attempted once');
    assert.ok(out.includes(0xaa),
      'raw track bytes flow after ffmpeg failure (replay)');
    assert.ok(logs.some((m) => m.includes('fallback')),
      'fallback logged: ' + logs.join(' | '));
    assert.strictEqual(streamer.normalizeBroken, true,
      'normalization disabled for this session after failure');
  } finally {
    res.emit('close');
    await run;
  }
});

test('PLAYER_RADIO_NORMALIZE=0 keeps 48k passthrough, no spawn', async () => {
  const files = { 'https://x/a48.mp3': fakeMp3(0xaa, 60, 0x94) };
  const calls = [];
  const cur = state({ track_id: 'suno:a', position: 0, duration: 30,
    last_seen: new Date().toISOString() });
  const res = fakeRes();
  const streamer = new R.RadioStreamer(res, {
    getState: async () => ({ ...cur, last_seen: new Date().toISOString() }),
    resolveAudio: async () => ({ url: 'https://x/a48.mp3', durationS: 2 }),
    fetchImpl: fakeFetch(files),
    spawnImpl: stubFfmpeg(calls),
    log: () => {},
    pollMs: 50,
    icy: false,
  });
  process.env.PLAYER_RADIO_NORMALIZE = '0';
  try {
    const run = streamer.run();
    try {
      await sleep(500);
      assert.strictEqual(calls.length, 0, 'no ffmpeg with kill switch');
      assert.ok(res.bytes().includes(0xaa), 'raw 48k bytes passthrough');
    } finally {
      res.emit('close');
      await run;
    }
  } finally {
    delete process.env.PLAYER_RADIO_NORMALIZE;
  }
});
