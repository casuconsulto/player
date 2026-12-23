// playlist share page ids (oz dec 23, 2026: clicking a playlist
// name -> "playlist not found"). every listed playlist was a
// derived system id (sys:all, sys:sc:<slug>, sys:artist:<name>,
// sys:dl:youtube:<id>) and the share page only accepted manual
// pl_ ids, so all of them 404'd client-side. the api resolves
// both shapes; the page must too, and links must percent-encode
// ids (colons, spaces, unicode in artist names).
// run: node --test tests/playlist-share.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(
  path.join(ROOT, 'assets/index-player.js'), 'utf8');

function shareRe() {
  const m = src.match(/var PL_SHARE_ID_RE = (\/.+\/);/);
  assert.ok(m, 'PL_SHARE_ID_RE present');
  return eval(m[1]); // eslint-disable-line no-eval
}

test('share id regex accepts manual + system ids', () => {
  const re = shareRe();
  for (const id of ['pl_abc123', 'sys:all', 'sys:suno',
    'sys:sc:kybalious', 'sys:sc-mine',
    'sys:artist:Rucka Rucka Ali', 'sys:artist:ożmøs',
    'sys:dl:youtube:PLGJe0fOpLLlQ']) {
    assert.ok(re.test(id), id);
  }
  for (const id of ['', 'sys:', 'pl_', 'nope', 'sys:a/b',
    '../etc', 'pl_ABC']) {
    assert.ok(!re.test(id), JSON.stringify(id));
  }
});

test('playlist links percent-encode the id', () => {
  assert.match(src,
    /name\.href = '\/playlist\/' \+ encodeURIComponent\(p\.id\) \+ '\/';/);
  const copies = src.match(
    /'\/playlist\/' \+ encodeURIComponent\(id\) \+ '\/'/g) || [];
  assert.strictEqual(copies.length, 2, 'both copy-link sites encode');
  assert.doesNotMatch(src, /'\/playlist\/' \+ (?:p\.)?id \+ '\/'/);
});

test('share page decodes the pathname segment before lookup', () => {
  assert.match(src, /shareId = decodeURIComponent\(shareId\)/);
  assert.match(src,
    /api\('\/api\/player\/playlist\?id=' \+ encodeURIComponent\(id\)\)/);
});

test('round trip: encoded sys id decodes to an accepted id', () => {
  const re = shareRe();
  for (const id of ['sys:all', 'sys:artist:Rucka Rucka Ali',
    'sys:dl:youtube:PLMZNfu5X_I0M']) {
    const seg = encodeURIComponent(id);
    assert.ok(!seg.includes('/'), seg);
    assert.ok(re.test(decodeURIComponent(seg)), id);
  }
});
