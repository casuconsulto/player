// station announcer contract, controller half (oz dec 17 2026
// 00:51 cst): stream-mode skip sends a queue intent, never a
// realtime local skip; display shows announcing/crossfading from
// radio.json and flips only on the advertised switch-complete.
// pure logic in assets/station.js; bar wiring asserted against
// index-player.js source (jsdom shell boot is delete-menu's job).
// spec: docs/radio-stream.md. run:
//   node --test tests/station.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const Station = require(path.join(__dirname, '..', 'assets/station.js'));

const cur = { track_id: 'suno:a', title: 'A Song', artist: 'oz',
  position: 42, duration: 180, is_playing: true };
const nxt = { track_id: 'suno:b', title: 'B Song', artist: 'oz' };

test('parseState: contract shape, phases preserved', () => {
  const s = Station.parseState({
    ok: true, phase: 'announcing', current: cur, next: nxt,
    pending: { intent_id: 'i1', action: 'next' }, switch_id: 17,
  });
  assert.strictEqual(s.phase, 'announcing');
  assert.strictEqual(s.current.track_id, 'suno:a');
  assert.strictEqual(s.next.title, 'B Song');
  assert.strictEqual(s.pending.action, 'next');
  assert.strictEqual(s.switch_id, 17);
  assert.ok(Station.isSwitching(s));
  assert.ok(Station.isSwitching(Station.parseState(
    { phase: 'crossfading', current: cur, next: nxt })));
  assert.ok(!Station.isSwitching(Station.parseState(
    { phase: 'playing', current: cur })));
});

test('parseState: defensive aliases + flat /now + garbage', () => {
  const alias = Station.parseState({
    state: 'cross_fading', current_track: { id: 'x', title: 'X' },
    next_track: nxt,
  });
  assert.strictEqual(alias.phase, 'cross-fading'); // verbatim-ish
  assert.strictEqual(alias.current.track_id, 'x');

  const now = Station.parseState({
    track: { track_id: 'suno:a', title: 'A Song', artist: 'oz' },
    is_playing: true, position: 9, duration: 100, stale: false,
  });
  assert.strictEqual(now.phase, 'playing');
  assert.strictEqual(now.current.position, 9);
  assert.strictEqual(Station.label(now), 'live — A Song — oz');

  const stale = Station.parseState({
    track: { track_id: 'suno:a', title: 'A Song', artist: 'oz' },
    is_playing: true, stale: true,
  });
  assert.strictEqual(stale.phase, 'off-air');
  assert.strictEqual(Station.parseState(null), null);
  assert.strictEqual(Station.parseState('nope'), null);
  assert.strictEqual(Station.parseState({}).current, null);
});

test('label: current stays now-playing through announce/crossfade', () => {
  const ann = Station.parseState(
    { phase: 'announcing', current: cur, next: nxt });
  assert.strictEqual(Station.label(ann),
    'announcing — up next: B Song — oz · now: A Song — oz');
  const xf = Station.parseState(
    { phase: 'crossfading', current: cur, next: nxt });
  assert.match(Station.label(xf), /^crossfading to B Song/);
  assert.match(Station.label(xf), /now: A Song/);
  assert.strictEqual(Station.label(Station.parseState(
    { phase: 'paused', current: cur })), 'paused — A Song — oz');
  assert.strictEqual(Station.label(null), 'off air — oz is not playing');
  assert.strictEqual(Station.label(Station.parseState(
    { phase: 'off-air', current: null })), 'off air — oz is not playing');
});

test('switchComplete: phase exit, switch_id, track change', () => {
  const ann = Station.parseState(
    { phase: 'announcing', current: cur, next: nxt, switch_id: 17 });
  const done = Station.parseState(
    { phase: 'playing', current: nxt, next: null, switch_id: 18 });
  assert.ok(Station.switchComplete(ann, done));
  // still announcing: no flip, display holds current
  assert.ok(!Station.switchComplete(ann, Station.parseState(
    { phase: 'crossfading', current: cur, next: nxt, switch_id: 17 })));
  // steady state polls are not switches
  const playing = Station.parseState(
    { phase: 'playing', current: cur, switch_id: 17 });
  assert.ok(!Station.switchComplete(playing, Station.parseState(
    { phase: 'playing', current: { ...cur, position: 50 },
      switch_id: 17 })));
  // switch_id alone (same track replayed) still completes
  assert.ok(Station.switchComplete(playing, Station.parseState(
    { phase: 'playing', current: cur, switch_id: 18 })));
  assert.ok(!Station.switchComplete(null, done));
});

test('intentBody + error messages: never a local skip', () => {
  assert.deepStrictEqual(
    Station.intentBody('next', { origin: 'web', token: 'tok' }),
    { action: 'next', origin: 'web', token: 'tok' });
  assert.deepStrictEqual(
    Station.intentBody('play-track',
      { track_id: 'suno:b', title: 'B Song', origin: 'desktop' }),
    { action: 'play-track', origin: 'desktop',
      track_id: 'suno:b', title: 'B Song' });
  // no token: field omitted, server 401 is the honest answer
  assert.ok(!('token' in Station.intentBody('prev', {})));
  assert.match(Station.intentErrorMessage(401), /log in as oz/);
  assert.match(Station.intentErrorMessage(404), /not live yet/);
  assert.match(Station.intentErrorMessage(501), /nothing skipped locally/);
  assert.match(Station.intentErrorMessage(0), /unreachable/);
  assert.match(Station.intentErrorMessage(500), /http 500/);
  // flat queue adoption fields (oz dec 17): queue_tracks +
  // queue_index ride every intent; empty array = explicit clear,
  // absent = no adoption
  const qt = Station.queueTracks(['a', 'b'],
    { a: { title: 'A', artist: 'oz', durationMs: 61000 } });
  assert.deepStrictEqual(qt, [
    { track_id: 'a', title: 'A', artist: 'oz', duration_s: 61 },
    { track_id: 'b', title: 'b', artist: '', duration_s: 0 }]);
  assert.deepStrictEqual(
    Station.intentBody('next',
      { queue_tracks: qt, queue_index: 1, token: 'tok' }),
    { action: 'next', origin: 'web', token: 'tok',
      queue_tracks: qt, queue_index: 1 });
  assert.deepStrictEqual(
    Station.intentBody('queue-sync',
      { queue_tracks: [], queue_index: -1 }),
    { action: 'queue-sync', origin: 'web',
      queue_tracks: [], queue_index: -1 });
  assert.ok(!('queue_tracks' in Station.intentBody('next', {})));
});

test('bar wiring: intent buttons, radio.json poll, direct untouched', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  assert.match(src, /id="radio-prev"/);
  assert.match(src, /id="radio-next"/);
  assert.match(src, /radioSendIntent\('prev'\)/);
  assert.match(src, /radioSendIntent\('next'\)/);
  assert.match(src, /\/radio\.json/);
  assert.match(src, /\/radio\/queue/);
  // intent only in stream mode; direct mode hides the buttons
  assert.match(src, /if \(radioMode !== 'stream'\) return false;/);
  assert.match(src, /if \(isSwitch && stationSending\) return false;/);
  assert.match(src, /radioEls\.nextBtn\.hidden = !stream/);
  // station.js loads before index-player in the shell
  const build = fs.readFileSync(
    path.join(__dirname, '..', 'build.py'), 'utf8');
  assert.ok(build.indexOf('/assets/station.js') <
    build.indexOf('/assets/index-player.js'));
  assert.match(build, /f"\/assets\/station\.js\?v=\{ASSET_V\}",/); // sw precache, version-stamped
});

test('mirrorQueue: local queue syncs station now-playing (oz dec 17)', () => {
  const st = (current, queue, next) => Station.parseState({
    phase: 'playing', current, queue, next: next || null });
  const tr = (id) => ({ track_id: id, title: id, artist: 'oz' });
  // absent now-playing added after old pos; station queue goes
  // after current but the local tail is PRESERVED behind it
  // (oz dec 17 bug: stream playing cleared the queue except
  // first+current — station only knew current+next)
  let m = Station.mirrorQueue(['a', 'b'], 0, st(tr('c'), [tr('a')]));
  assert.deepStrictEqual(m.queue, ['a', 'c', 'a', 'b']);
  assert.strictEqual(m.queuePos, 1);
  assert.ok(m.changed);
  assert.strictEqual(m.added[0].track_id, 'c');
  // repeated poll of the same state: stable/idempotent
  m = Station.mirrorQueue(m.queue, m.queuePos, st(tr('c'), [tr('a')]));
  assert.deepStrictEqual(m.queue, ['a', 'c', 'a', 'b']);
  assert.strictEqual(m.changed, false);
  // advance to tail head like direct mode; empty station queue
  // + advertised next already next: rest preserved, no churn
  m = Station.mirrorQueue(m.queue, m.queuePos, st(tr('a'), [], tr('b')));
  assert.deepStrictEqual(m.queue, ['a', 'c', 'a', 'b']);
  assert.strictEqual(m.queuePos, 2);
  // steady state: no change (position-only polls don't churn)
  m = Station.mirrorQueue(m.queue, m.queuePos, st(tr('a'), [tr('b')]));
  assert.strictEqual(m.changed, false);
  assert.strictEqual(m.queuePos, 2);
  // station knows only next: everything after survives
  m = Station.mirrorQueue(['a', 'b', 'c', 'd', 'e'], 0,
    st(tr('a'), [tr('b')]));
  assert.deepStrictEqual(m.queue, ['a', 'b', 'c', 'd', 'e']);
  assert.strictEqual(m.changed, false);
  // station tail reorders head, local remainder keeps order;
  // multiset: duplicate ids keep their count, polls stable
  m = Station.mirrorQueue(['a', 'b', 'x', 'b', 'c'], 0,
    st(tr('a'), [tr('x'), tr('b')]));
  assert.deepStrictEqual(m.queue, ['a', 'x', 'b', 'b', 'c']);
  m = Station.mirrorQueue(m.queue, m.queuePos,
    st(tr('a'), [tr('x'), tr('b')]));
  assert.deepStrictEqual(m.queue, ['a', 'x', 'b', 'b', 'c']);
  assert.strictEqual(m.changed, false);
  // empty station queue + advertised next not already next:
  // inserted after current, local tail preserved behind it
  m = Station.mirrorQueue(['a', 'b', 'c'], 0, st(tr('a'), [], tr('z')));
  assert.deepStrictEqual(m.queue, ['a', 'z', 'b', 'c']);
  m = Station.mirrorQueue(m.queue, m.queuePos, st(tr('a'), [], tr('z')));
  assert.deepStrictEqual(m.queue, ['a', 'z', 'b', 'c']);
  assert.strictEqual(m.changed, false);
  // queue unknown (/now fallback): pos syncs, tail untouched
  const nowOnly = Station.parseState({ track: tr('c'),
    is_playing: true });
  assert.strictEqual(nowOnly.queue_known, false);
  m = Station.mirrorQueue(['a', 'c', 'a', 'b'], 2, nowOnly);
  assert.deepStrictEqual(m.queue, ['a', 'c', 'a', 'b']);
  assert.strictEqual(m.queuePos, 1);
  // off-air / no current: unchanged
  m = Station.mirrorQueue(['a'], 0,
    Station.parseState({ phase: 'off-air', current: tr('b'),
      queue: [] }));
  assert.deepStrictEqual(m.queue, ['a']);
  assert.strictEqual(m.changed, false);
  // empty local queue: now-playing becomes the queue
  m = Station.mirrorQueue([], -1, st(tr('x'), [tr('y')]));
  assert.deepStrictEqual(m.queue, ['x', 'y']);
  assert.strictEqual(m.queuePos, 0);
});

test('mirror wiring: stream-only, registry synthesis, sheet render', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  assert.match(src, /Station\.mirrorQueue\(queue, queuePos, state\)/);
  // mirror only while listening to / controlling the station —
  // a visitor share-page landing must not get its queue hijacked
  // before first play (malcom dec 19 2026)
  assert.match(src, /radioMode === 'stream' && \(radioPlaying \|\| stationControl\(\)\)/);
  assert.match(src, /source: 'station'/);
});

test('adoption wiring: stream intents carry local queue (oz dec 17)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  // every stream control path sends queue_tracks + queue_index
  assert.match(src, /intentOpts\.queue_tracks = Station\.queueTracks/);
  assert.match(src, /intentOpts\.queue_index = targetIdx/);
  assert.match(src, /radioSendIntent\('queue-sync'/); // entering/edit/clear
  assert.match(src, /radioSendIntent\('queue-add', \{ tracks: \[id\] \}\)/);
  assert.match(src, /radioSendIntent\('queue-next', \{ tracks: \[id\] \}\)/);
  assert.match(src, /radioSendIntent\('playlist'/);
  assert.match(src, /radioSendIntent\('play-track'/);
  // station control gated on oz token; direct/visitor untouched
  assert.match(src, /return radioMode === 'stream' && !!ozToken\(\);/);
  // clear upcoming sends explicit short queue
  assert.match(src, /explicitQueue: true/);
  assert.match(src, /id="qs-clear"|qsClear/);
  const build = fs.readFileSync(
    path.join(__dirname, '..', 'build.py'), 'utf8');
  assert.match(build, /id="qs-clear"/);
});

test('double-click current track resumes, no queue mutation (oz dec 17)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  // queue sheet: clicking the current spot resumes
  assert.match(src, /if \(idx === queuePos\) \{ resumeCurrent\(\); return; \}/);
  // track list tap on current: resume before add/replace
  assert.match(src, /if \(isCurrentTrack\(id\)\) \{ resumeCurrent\(\); return; \}/);
  assert.match(src, /function resumeCurrent\(\)/);
  assert.match(src, /stationState\.current\.track_id === id/);
});
