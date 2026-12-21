// web visualizer feed (oz dec 17 2026: "web visualizer not
// working"). two causes: the 343 embed url 404'd (deploy set
// dropped vercel.json's /embed/ rewrite — registry-side fix,
// verified live), and in stream mode the viz loop keyed off
// the direct deck, which sits paused while radioAudio makes
// the sound, so the embed starved. these pin the feed wiring
// in assets/index-player.js (source assertions, station.test
// idiom; jsdom shell boot is delete-menu's job).
// run: node --test tests/visualizer.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(
  path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');

test('vizSource prefers the radio stream while it plays', () => {
  assert.match(src, /function vizSource\(\) \{/);
  assert.match(src,
    /radioPlaying &&\s*\n?\s*radioAudio && radioAudio\.src/);
  assert.match(src, /return \{ src: radioAudio\.src, live: true/);
  assert.match(src, /return \{ src: audio\.src, live: false/);
});

test('viz tick gates on the effective source, not the direct deck', () => {
  assert.match(src, /var source = vizSource\(\);\s*\n\s*if \(!source\) \{/);
  assert.match(src, /vizSyncShadow\(source\)/);
  // the old starvation gate is gone
  assert.doesNotMatch(src,
    /if \(audio\.paused\) \{\s*\n\s*if \(vizShadow/);
});

test('live shadow is never seeked (join-clock drift)', () => {
  assert.match(src, /if \(!source\.live\) \{\s*\n\s*vizShadow\.currentTime/);
  assert.match(src, /\} else if \(!source\.live &&/);
});

test('stream start/stop drives the viz loop', () => {
  const toggle = src.slice(src.indexOf('function radioToggle()'));
  assert.match(toggle.slice(0, 1600), /if \(vizOn\) \{[\s\S]*vizStartLoop\(\)/);
  const stop = src.slice(src.indexOf('function radioStop()'));
  assert.match(stop.slice(0, 900),
    /if \(vizOn && \(!audio \|\| audio\.paused\)\) \{[\s\S]*vizStopLoop\(\)/);
});

test('direct-deck pause cannot kill a stream-fed viz', () => {
  assert.match(src, /if \(vizOn && !radioPlaying\) \{\s*\n\s*vizStopLoop\(\)/);
});

test('embed url is the file, not the droppable rewrite', () => {
  assert.match(src, /343\.casuconsulto\.click\/embed\.html\?embed=1/);
  assert.doesNotMatch(src, /343\.casuconsulto\.click\/embed\/\?/);
});

test('toggle/open start the loop from either mode', () => {
  assert.match(src, /if \(vizSource\(\)\) \{ ensureVizAudio\(\); vizStartLoop\(\); \}/);
  assert.match(src, /if \(vizSource\(\)\) vizStartLoop\(\);/);
});
