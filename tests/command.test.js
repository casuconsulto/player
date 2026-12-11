// command channel checks (dec 11, 2026): ordered queue instead of
// single slot, play-track/queue commands, scoped PLAYER_COMMAND_KEY
// auth for POST (MCP endpoint) that can never receive. KV stubbed
// in-memory via the shared _lib object. run:
//   node --test tests/command.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

process.env.KV_REST_API_URL = 'https://kv.example.test';
process.env.KV_REST_API_TOKEN = 'test-kv-token';

const lib = require(path.join(__dirname, '..', 'api/player/_lib.js'));
const handler = require(path.join(__dirname, '..', 'api/player/_command.js'));

// in-memory KV behind a fetch stub: _lib talks to the upstash REST
// pipeline, and validateOzToken calls the module-internal kv(), so
// stubbing lib.kv alone wouldn't intercept it — stub fetch instead.
let store;
global.fetch = async (url, opts) => {
  const commands = JSON.parse(opts.body);
  const results = commands.map(([op, key, value]) => {
    if (op === 'GET') return { result: store.has(key) ? store.get(key) : null };
    if (op === 'SET') { store.set(key, value); return { result: 'OK' }; }
    if (op === 'DEL') return { result: store.delete(key) ? 1 : 0 };
    throw new Error('unexpected kv op ' + op);
  });
  return { ok: true, status: 200, json: async () => results };
};

const OZ_TOKEN = 'a'.repeat(32); // hex, >=16: validateOzToken shape
function seed() {
  store = new Map();
  store.set(lib.SESSIONS_PREFIX + OZ_TOKEN, JSON.stringify({
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600e3).toISOString(),
  }));
  delete process.env.PLAYER_COMMAND_KEY;
}

function mockRes() {
  return {
    headers: {}, body: '', statusCode: 0,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = JSON.stringify(o); return this; },
    parsed() { return JSON.parse(this.body); },
  };
}
async function post(body, headers) {
  const res = mockRes();
  await handler({ method: 'POST', body, headers: headers || {}, query: {} }, res);
  return res;
}
async function get(query, headers) {
  const res = mockRes();
  await handler({ method: 'GET', query: query || {}, headers: headers || {} }, res);
  return res;
}

// ---- auth -----------------------------------------------------------

test('POST without any credential is 401, even for unknown cmd', async () => {
  seed();
  assert.strictEqual((await post({ cmd: 'pause' })).statusCode, 401);
  assert.strictEqual((await post({ cmd: 'bogus' })).statusCode, 401,
    'auth before validation');
});

test('POST with oz token works (remote page path)', async () => {
  seed();
  const res = await post({ token: OZ_TOKEN, cmd: 'pause' });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.parsed().queued, 1);
});

test('command key: bearer header and body field, right key only', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'sekrit-key-123';
  assert.strictEqual((await post({ cmd: 'pause' },
    { authorization: 'Bearer sekrit-key-123' })).statusCode, 200);
  assert.strictEqual((await post(
    { cmd: 'pause', command_key: 'sekrit-key-123' })).statusCode, 200);
  assert.strictEqual((await post({ cmd: 'pause' },
    { authorization: 'Bearer wrong-key-1234' })).statusCode, 401);
  assert.strictEqual((await post({ cmd: 'pause' },
    { authorization: 'Bearer short' })).statusCode, 401,
    'length guard, no throw');
  assert.strictEqual((await post(
    { cmd: 'pause', command_key: '' })).statusCode, 401);
});

test('command key disabled when env unset (no empty match)', async () => {
  seed();
  assert.strictEqual((await post({ cmd: 'pause' },
    { authorization: 'Bearer ' })).statusCode, 401);
  assert.strictEqual((await post(
    { cmd: 'pause', command_key: '' })).statusCode, 401);
  assert.strictEqual(handler.validCommandKey(
    { headers: { authorization: 'Bearer x' } }, {}), false);
});

test('command key can never receive: GET with key is 401', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'sekrit-key-123';
  await post({ cmd: 'pause' }, { authorization: 'Bearer sekrit-key-123' });
  const res = await get({}, { authorization: 'Bearer sekrit-key-123' });
  assert.strictEqual(res.statusCode, 401);
  const res2 = await get({ oztoken: 'sekrit-key-123' });
  assert.strictEqual(res2.statusCode, 401);
  // queue untouched by the rejected reads
  const ok = await get({ oztoken: OZ_TOKEN });
  assert.strictEqual(ok.parsed().cmds.length, 1);
});

// ---- queue ----------------------------------------------------------

test('queue preserves order; GET takes all once and clears', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer k' };
  await post({ cmd: 'play-track', track_id: 'suno:abc', title: 'Song' }, h);
  await post({ cmd: 'queue', track_id: 'sc:def', next: true }, h);
  await post({ cmd: 'volume', level: 0.5 }, h);
  const res = await get({ oztoken: OZ_TOKEN });
  const body = res.parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.cmd),
    ['play-track', 'queue', 'volume']);
  assert.strictEqual(body.cmds[0].args.track_id, 'suno:abc');
  assert.strictEqual(body.cmds[1].args.next, true);
  assert.strictEqual(body.cmd.cmd, 'play-track', 'legacy alias = first');
  const again = await get({ oztoken: OZ_TOKEN });
  assert.deepStrictEqual(again.parsed().cmds, []);
  assert.strictEqual(again.parsed().cmd, null);
});

test('queue caps at 20, oldest dropped', async () => {
  seed();
  for (let i = 0; i < 25; i++) {
    await post({ token: OZ_TOKEN, cmd: 'seek', seconds: i });
  }
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.strictEqual(body.cmds.length, handler.QUEUE_CAP);
  assert.strictEqual(body.cmds[0].args.seconds, 5, 'oldest five dropped');
  assert.strictEqual(body.cmds[19].args.seconds, 24);
});

test('stale commands never delivered, fresh ones survive', async () => {
  seed();
  const old = new Date(Date.now() - lib.CMD_MAX_AGE_MS - 1000).toISOString();
  const fresh = new Date().toISOString();
  store.set(lib.CMD_OZ_KEY, JSON.stringify([
    { id: '1', cmd: 'pause', args: {}, created_at: old },
    { id: '2', cmd: 'play', args: {}, created_at: fresh },
  ]));
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.cmd), ['play']);
});

test('append drops stale entries already in the queue', async () => {
  seed();
  const old = new Date(Date.now() - lib.CMD_MAX_AGE_MS - 1000).toISOString();
  store.set(lib.CMD_OZ_KEY, JSON.stringify([
    { id: '1', cmd: 'pause', args: {}, created_at: old },
  ]));
  const res = await post({ token: OZ_TOKEN, cmd: 'play' });
  assert.strictEqual(res.parsed().queued, 1);
});

test('pre-queue single-object stored shape still delivers', async () => {
  seed();
  store.set(lib.CMD_OZ_KEY, JSON.stringify({
    id: 'x', cmd: 'pause', args: {}, created_at: new Date().toISOString(),
  }));
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.cmd), ['pause']);
});

// ---- validation -----------------------------------------------------

test('play-track/queue arg validation', async () => {
  seed();
  const t = { token: OZ_TOKEN };
  assert.strictEqual((await post({ ...t, cmd: 'play-track' })).statusCode, 400);
  assert.strictEqual((await post(
    { ...t, cmd: 'play-track', track_id: '' })).statusCode, 400);
  assert.strictEqual((await post(
    { ...t, cmd: 'play-track', track_id: 'x'.repeat(129) })).statusCode, 400);
  assert.strictEqual((await post(
    { ...t, cmd: 'play-track', track_id: 42 })).statusCode, 400);
  assert.strictEqual((await post(
    { ...t, cmd: 'queue', track_id: 'a', next: 'yes' })).statusCode, 400);
  assert.strictEqual((await post(
    { ...t, cmd: 'queue', track_id: 'a', title: 7 })).statusCode, 400);
  assert.strictEqual((await post(
    { ...t, cmd: 'play-track', track_id: 'x'.repeat(128) })).statusCode, 200);
  // title capped, not rejected
  await post({ ...t, cmd: 'queue', track_id: 'a', title: 'y'.repeat(500) });
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  const q = body.cmds.find((c) => c.cmd === 'queue');
  assert.strictEqual(q.args.title.length, 200);
});

test('unknown command with valid auth is 400', async () => {
  seed();
  assert.strictEqual(
    (await post({ token: OZ_TOKEN, cmd: 'explode' })).statusCode, 400);
});
