// radio stream checks (dec 16 2026): pls shape, splice decision,
// frame alignment, icy blocks, and the streamer end-to-end against
// fake upstreams (splice on track change, silence off-air, hold on
// pause). spec: docs/radio-stream.md. run:
//   node --test tests/radio.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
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

// fake mp3: frames whose bodies carry a marker byte per track
function fakeMp3(marker, frames) {
  const parts = [];
  for (let i = 0; i < frames; i++) {
    const f = Buffer.alloc(417, marker);
    f[0] = 0xff; f[1] = 0xfb; f[2] = 0x90; f[3] = 0x00;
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
  await sleep(1200);
  const out = res.bytes();
  assert.ok(out.length > R.METAINT, 'bytes flow while off air');
  assert.ok(out.includes(Buffer.from("StreamTitle='la.playa radio — off air';")),
    'icy off-air title present');
  res.emit('close');
  await run;
});
