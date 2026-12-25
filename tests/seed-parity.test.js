// seed parity (dec 18 2026): gate for any future seed
// runtime-source move. the baked seed (_tracks.js) is generated
// by build.py from local inputs (music/data.json, suno-explorer
// data + upload lists + ozmos.db lyrics, yung-innanet.json,
// suno-covers.json) — there is no live seed service to fetch
// from, and _meta.js/_ids.js derive from the same build. moving
// only _tracks to a runtime file would fork it from _meta/_ids,
// so the seed stays baked until all three move together; this
// test proves the current snapshot is internally exact
// (slug/short-id/meta/data.json) so that move, when it comes,
// starts from a proven-parity baseline.
// node --test tests/seed-parity.test.js
'use strict';
process.env.SSR_NO_LIVE = '1';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const tracks = require(path.join(ROOT, 'api/player/_tracks'));
const meta = require(path.join(ROOT, 'api/player/_meta'));
const ids = require(path.join(ROOT, 'api/player/_ids'));
const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'data.json'), 'utf8'));
const { shortIdFor } = require(path.join(ROOT, 'api/player/_ssr'))._internals;

test('seed snapshot parity: tracks == data.json == meta == ids', () => {
  assert.strictEqual(data.length, tracks.length);
  assert.strictEqual(Object.keys(meta).length, tracks.length);
  assert.strictEqual(ids.size, tracks.length);
  const slugs = new Set(), shorts = new Set(), idSet = new Set();
  tracks.forEach((t, i) => {
    assert.strictEqual(data[i].id, t.id);
    assert.strictEqual(data[i].slug, t.slug);
    assert.strictEqual(data[i].short_id, t.short_id);
    assert.strictEqual(shortIdFor(t.id), t.short_id, t.id);
    assert.ok(meta[t.id], t.id);
    // wave 3 corpus dedupe: meta entries ARE the track rows
    // (one heap copy), and every field the old generated _meta
    // carried is present with the same value on the row.
    assert.strictEqual(meta[t.id], t, t.id);
    for (const k of ['title', 'artist', 'source', 'cover_url',
      'short_id', 'album', 'audio_url', 'duration_ms',
      'permalink_url', 'suno_clip_id', 'suno_group', 'account']) {
      assert.strictEqual(meta[t.id][k] ?? null, t[k] ?? null,
        `${t.id} ${k}`);
    }
    assert.ok(ids.has(t.id), t.id);
    slugs.add(t.slug); shorts.add(t.short_id); idSet.add(t.id);
  });
  assert.strictEqual(slugs.size, tracks.length, 'slug collision');
  assert.strictEqual(shorts.size, tracks.length, 'short-id collision');
  assert.strictEqual(idSet.size, tracks.length, 'id collision');
});
