// /np stale dec 13 2026: api-base regex dropped query-string urls
// (command poll stayed vercel), heartbeat 400 unknown track for
// live-merged tracks absent from baked _meta.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

test('api-base rewrites query-string api urls', async () => {
  const seen = [];
  const sandbox = {
    localStorage: { getItem: () => null },
    navigator: { sendBeacon: (u) => { seen.push(u); return true; } },
    Request,
  };
  sandbox.window = sandbox;
  sandbox.fetch = (u) => { seen.push(u); return Promise.resolve({}); };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'assets', 'api-base.js'), 'utf8'), sandbox);
  await sandbox.fetch('/api/player/command?oztoken=x&sid=y');
  await sandbox.fetch('/api/player/now');
  sandbox.navigator.sendBeacon('/api/player/now?x=1', 'b');
  assert.deepEqual(seen, [
    'https://api.casuconsulto.click/player/command?oztoken=x&sid=y',
    'https://api.casuconsulto.click/player/now',
    'https://api.casuconsulto.click/player/now?x=1',
  ]);
});

test('now heartbeat accepts live-merged track with client metadata', async () => {
  const os = require('os');
  const crypto = require('crypto');
  const http = require('http');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-np-'));
  process.env.PLAYER_STORE_FILE = path.join(dir, 'store.json');
  process.env.PLAYER_OZ_PASSCODE_HASH = crypto.createHash('sha256').update('test-pass').digest('hex');
  process.env.SSR_NO_LIVE = '1';
  delete require.cache[require.resolve('../service/player-api')];
  const { route } = require('../service/player-api');
  const server = http.createServer((req, res) => route(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }));
  await new Promise((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    let r = await fetch(base + '/player/now', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_id: 'sc:9999999999', title: 'new track', artist: 'morbid', source: 'soundcloud',
        is_playing: true, position: 3, duration: 100, sid: 'np-test-sid', device_class: 'web', label: 'web' }) });
    assert.equal(r.status, 200);
    r = await fetch(base + '/player/now?session=np-test-sid');
    const d = await r.json();
    assert.equal(d.track.title, 'new track');
    assert.equal(d.is_playing, true);
    assert.equal(d.stale, false);
  } finally { server.close(); }
});
