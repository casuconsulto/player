// one-time auto-login handoff (dec 13, 2026): mint with a valid oz
// token, exchange exactly once, expiry + wrong code rejected.
// KV stubbed in-memory via fetch, same shape as command.test.js.
// run: node --test tests/handoff.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

process.env.KV_REST_API_URL = 'https://kv.example.test';
process.env.KV_REST_API_TOKEN = 'test-token';

const lib = require(path.join(__dirname, '..', 'api/player/_lib.js'));
const handler = require(path.join(__dirname, '..', 'api/player/_handoff.js'));

let store;
global.fetch = async (url, opts) => {
  const commands = JSON.parse(opts.body);
  const results = commands.map(([op, key, value]) => {
    if (op === 'GET') return { result: store.has(key) ? store.get(key) : null };
    if (op === 'GETDEL') {
      const v = store.has(key) ? store.get(key) : null;
      store.delete(key);
      return { result: v };
    }
    if (op === 'SET') { store.set(key, value); return { result: 'OK' }; }
    throw new Error('unexpected kv op ' + op);
  });
  return { ok: true, status: 200, json: async () => results };
};

const OZ_TOKEN = 'a'.repeat(48);
function seed() {
  store = new Map();
  store.set(lib.SESSIONS_PREFIX + OZ_TOKEN, JSON.stringify({
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600e3).toISOString(),
  }));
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
async function post(body) {
  const res = mockRes();
  await handler({ method: 'POST', body, headers: {}, query: {} }, res);
  return res;
}

test('mint requires a valid oz token', async () => {
  seed();
  assert.strictEqual((await post({ token: 'b'.repeat(48) })).statusCode, 401);
  assert.strictEqual((await post({})).statusCode, 400);
  const res = await post({ token: OZ_TOKEN });
  assert.strictEqual(res.statusCode, 200);
  assert.match(res.parsed().code, /^[0-9a-f]{32}$/);
  assert.strictEqual(res.parsed().expires_in, 60);
  // only the hash is stored, never the code itself
  for (const key of store.keys())
    assert.ok(!key.includes(res.parsed().code), key);
});

test('exchange works exactly once', async () => {
  seed();
  const code = (await post({ token: OZ_TOKEN })).parsed().code;
  const first = await post({ code });
  assert.strictEqual(first.statusCode, 200);
  assert.strictEqual(first.parsed().token, OZ_TOKEN);
  assert.strictEqual((await post({ code })).statusCode, 401, 'replay rejected');
});

test('wrong and malformed codes are 401', async () => {
  seed();
  await post({ token: OZ_TOKEN });
  assert.strictEqual((await post({ code: 'c'.repeat(32) })).statusCode, 401);
  assert.strictEqual((await post({ code: 'nope' })).statusCode, 401);
  assert.strictEqual((await post({ code: '' })).statusCode, 400);
});

test('expired code is 401 even if kv ttl lagged', async () => {
  seed();
  const code = (await post({ token: OZ_TOKEN })).parsed().code;
  const key = [...store.keys()].find((k) => k.startsWith(lib.HANDOFF_PREFIX));
  const rec = JSON.parse(store.get(key));
  rec.expires_at = new Date(Date.now() - 1000).toISOString();
  store.set(key, JSON.stringify(rec));
  assert.strictEqual((await post({ code })).statusCode, 401);
});

test('revoked session cannot be handed off', async () => {
  seed();
  const code = (await post({ token: OZ_TOKEN })).parsed().code;
  store.delete(lib.SESSIONS_PREFIX + OZ_TOKEN);
  assert.strictEqual((await post({ code })).statusCode, 401);
});

test('GET is 405', async () => {
  seed();
  const res = mockRes();
  await handler({ method: 'GET', headers: {}, query: {} }, res);
  assert.strictEqual(res.statusCode, 405);
});
