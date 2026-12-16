// api-box service parity: same handlers over file store.
// run: node --test tests/api-box.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-api-'));
process.env.PLAYER_STORE_FILE = path.join(dir, 'store.json');
process.env.PLAYER_OZ_PASSCODE_HASH = crypto.createHash('sha256').update('test-pass').digest('hex');
process.env.SSR_NO_LIVE = '1';

const { route } = require('../service/player-api');
const server = http.createServer((req, res) => route(req, res).catch((e) => { res.statusCode = 500; res.end(String(e)); }));
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function call(method, p, body) {
  const r = await fetch(base + p, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

test('health + unknown route', async () => {
  assert.equal((await call('GET', '/player/health')).json.ok, true);
  assert.equal((await call('GET', '/player/nope')).status, 404);
});

test('auth wrong then right, token validates for command', async () => {
  assert.equal((await call('POST', '/player/auth', { passcode: 'no' })).status, 401);
  const ok = await call('POST', '/player/auth', { passcode: 'test-pass' });
  assert.equal(ok.status, 200);
  const token = ok.json.token;
  const cmd = await call('POST', '/player/command', { cmd: 'pause', token, target: 'desktop' });
  assert.equal(cmd.status, 200);
  const take = await call('GET', `/player/command?oztoken=${token}&target=desktop`);
  assert.equal(take.status, 200);
  assert.ok(JSON.stringify(take.json).includes('pause'));
});

test('now heartbeat + read, play + stats', async () => {
  const now = await call('GET', '/player/now');
  assert.equal(now.status, 200);
  const stats = await call('GET', '/player/stats');
  assert.equal(stats.status, 200);
});

test('library search + add proxy auth gate', async () => {
  const s = await call('GET', '/player/library/search?q=mvsk&limit=5');
  assert.equal(s.status, 200);
  assert.ok(s.json.total >= 1);
  assert.equal((await call('GET', '/player/add/api/library.json')).status, 401);
});

test('store nx/ex/getdel semantics', async () => {
  const store = require('../api/player/_store');
  assert.equal(store.exec(['SET', 'k', '1', 'NX', 'EX', '60']), 'OK');
  assert.equal(store.exec(['SET', 'k', '2', 'NX']), null);
  assert.equal(store.exec(['GETDEL', 'k']), '1');
  assert.equal(store.exec(['GET', 'k']), null);
});

test('store saves coalesce async, flush persists (dec 14 timeout fix)', async () => {
  const store = require('../api/player/_store');
  store.exec(['SET', 'coalesce', 'v1']);
  store.exec(['SET', 'coalesce', 'v2']);
  // in-memory authoritative immediately, disk after debounce/flush
  assert.equal(store.exec(['GET', 'coalesce']), 'v2');
  store.flush();
  const onDisk = JSON.parse(fs.readFileSync(process.env.PLAYER_STORE_FILE, 'utf8'));
  assert.equal(onDisk.coalesce.v, 'v2');
  store.exec(['DEL', 'coalesce']);
  store.flush();
});
