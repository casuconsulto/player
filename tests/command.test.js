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
let kvCommands;
global.fetch = async (url, opts) => {
  const commands = JSON.parse(opts.body);
  kvCommands.push(...commands);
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
  kvCommands = [];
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

// ---- origin tag + dialogues + result channel (dec 14, 2026) ----

async function postResult(body, headers) {
  const res = mockRes();
  await handler({
    method: 'POST', body, headers: headers || {},
    query: { sub: 'result' }, url: '/api/player/command/result',
  }, res);
  return res;
}
async function getResult(query, headers) {
  const res = mockRes();
  await handler({
    method: 'GET', headers: headers || {},
    query: { sub: 'result', ...(query || {}) },
    url: '/api/player/command/result',
  }, res);
  return res;
}

test('origin tagged by credential and returned on GET', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  await post({ cmd: 'pause' }, { authorization: 'Bearer k' });
  await post({ token: OZ_TOKEN, cmd: 'play' });
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.origin),
    ['mcp', 'remote']);
  assert.strictEqual(body.cmds[0].max_age_ms, lib.CMD_MAX_AGE_MS);
});

test('dialogue: command key only, schema stored normalized', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const dialogue = {
    cmd: '__dialogue', title: 'which one?', body: 'pick',
    fields: [
      { id: 'name', label: 'call it?', type: 'text', required: true,
        placeholder: '...', multiline: false, junk: 'dropped' },
      { id: 'pick', label: 'which?', type: 'choice',
        options: ['a', 'b'], required: true },
      { id: 'go', label: 'proceed?', type: 'yes-no-other' },
    ],
    timeout_secs: 300,
  };
  // oz token cannot send dialogues
  assert.strictEqual(
    (await post({ token: OZ_TOKEN, ...dialogue })).statusCode, 403);
  const res = await post(dialogue, { authorization: 'Bearer k' });
  assert.strictEqual(res.statusCode, 200);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.strictEqual(body.cmds.length, 1);
  const entry = body.cmds[0];
  assert.strictEqual(entry.cmd, '__dialogue');
  assert.strictEqual(entry.origin, 'mcp');
  assert.strictEqual(entry.max_age_ms, 300 * 1000);
  assert.strictEqual(entry.args.title, 'which one?');
  assert.strictEqual(entry.args.fields.length, 3);
  assert.strictEqual(entry.args.fields[0].junk, undefined,
    'unknown field keys dropped');
  assert.deepStrictEqual(entry.args.fields[1].options, ['a', 'b']);
  assert.strictEqual(entry.args.timeout_secs, 300);
});

test('dialogue validation caps', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer k' };
  const base = { cmd: '__dialogue', title: 't' };
  const bad = [
    { ...base, title: '' },
    { ...base, title: 'x'.repeat(201) },
    { ...base, title: 7 },
    { cmd: '__dialogue' },
    { ...base, body: 'x'.repeat(4001) },
    { ...base, body: 7 },
    { ...base, fields: 'nope' },
    { ...base, fields: Array.from({ length: 13 }, (_, i) => (
      { id: 'f' + i, label: 'l', type: 'text' })) },
    { ...base, fields: [{ id: 'Bad Id', label: 'l', type: 'text' }] },
    { ...base, fields: [{ id: '', label: 'l', type: 'text' }] },
    { ...base, fields: [{ id: 'x'.repeat(65), label: 'l', type: 'text' }] },
    { ...base, fields: [
      { id: 'a', label: 'l', type: 'text' },
      { id: 'a', label: 'l', type: 'text' }] },
    { ...base, fields: [{ id: 'a', label: '', type: 'text' }] },
    { ...base, fields: [{ id: 'a', label: 'l', type: 'slider' }] },
    { ...base, fields: [{ id: 'a', label: 'l', type: 'choice' }] },
    { ...base, fields: [{ id: 'a', label: 'l', type: 'choice',
      options: [] }] },
    { ...base, fields: [{ id: 'a', label: 'l', type: 'choice',
      options: Array.from({ length: 25 }, (_, i) => 'o' + i) }] },
    { ...base, fields: [{ id: 'a', label: 'l', type: 'choice',
      options: ['ok', 7] }] },
    { ...base, fields: [{ id: 'a', label: 'l', type: 'text',
      required: 'yes' }] },
    { ...base, timeout_secs: 'soon' },
  ];
  for (const body of bad) {
    assert.strictEqual((await post(body, h)).statusCode, 400,
      JSON.stringify(body).slice(0, 80));
  }
  // boundary values pass
  assert.strictEqual((await post(
    { ...base, title: 'x'.repeat(200), body: 'y'.repeat(4000) }, h))
    .statusCode, 200);
  assert.strictEqual((await post({ ...base, fields: [
    { id: 'a', label: 'l', type: 'choice',
      options: Array.from({ length: 24 }, (_, i) => 'o' + i) }] }, h))
    .statusCode, 200);
});

test('dialogue timeout clamped 30..900, default 300', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer k' };
  await post({ cmd: '__dialogue', title: 'a', timeout_secs: 5 }, h);
  await post({ cmd: '__dialogue', title: 'b', timeout_secs: 99999 }, h);
  await post({ cmd: '__dialogue', title: 'c' }, h);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.args.timeout_secs),
    [30, 900, 300]);
  assert.deepStrictEqual(body.cmds.map((c) => c.max_age_ms),
    [30000, 900000, 300000]);
});

test('freshEntries respects per-entry max_age_ms', async () => {
  seed();
  const twoMinAgo = new Date(Date.now() - 120 * 1000).toISOString();
  store.set(lib.CMD_OZ_KEY, JSON.stringify([
    { id: '1', cmd: 'pause', args: {}, created_at: twoMinAgo },
    { id: '2', cmd: '__dialogue', args: { title: 't' },
      origin: 'mcp', max_age_ms: 300 * 1000, created_at: twoMinAgo },
    { id: '3', cmd: '__dialogue', args: { title: 't' },
      origin: 'mcp', max_age_ms: 30 * 1000, created_at: twoMinAgo },
  ]));
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.id), ['2'],
    'dialogue within its timeout delivers; 60s command and '
    + 'expired dialogue do not');
});

test('result channel: oz posts, command key reads back', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const result = {
    id: 'abc123', kind: 'approval', decision: 'other',
    other_kind: 'no-instead', text: 'play the other one',
    executed: false, answered_via: 'wpf',
  };
  // not answered yet
  let res = await getResult({ id: 'abc123' },
    { authorization: 'Bearer k' });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.parsed(), { ok: true, result: null });
  // command key can never forge an answer
  res = await postResult({ id: 'abc123', result },
    { authorization: 'Bearer k' });
  assert.strictEqual(res.statusCode, 401);
  // oz token posts
  res = await postResult({ token: OZ_TOKEN, id: 'abc123', result });
  assert.strictEqual(res.statusCode, 200);
  const setCmd = kvCommands.find(
    (c) => c[0] === 'SET' && c[1] === lib.CMD_RESULT_PREFIX + 'abc123');
  assert.ok(setCmd, 'stored under player:cmd-result:<id>');
  assert.deepStrictEqual(setCmd.slice(3), ['EX', 600]);
  // command key and oz token both read it back
  res = await getResult({ id: 'abc123' }, { authorization: 'Bearer k' });
  assert.deepStrictEqual(res.parsed().result, result);
  res = await getResult({ id: 'abc123', oztoken: OZ_TOKEN });
  assert.deepStrictEqual(res.parsed().result, result);
  // no credential / bad id
  assert.strictEqual((await getResult({ id: 'abc123' })).statusCode, 401);
  assert.strictEqual((await getResult({},
    { authorization: 'Bearer k' })).statusCode, 400);
  assert.strictEqual((await postResult(
    { token: OZ_TOKEN, id: '../evil', result })).statusCode, 400);
  assert.strictEqual((await postResult(
    { token: OZ_TOKEN, id: 'abc123', result: 'yes' })).statusCode, 400);
});

test('result subpath sniffed from raw url (api-box dispatch)', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const res = mockRes();
  await handler({
    method: 'GET', headers: { authorization: 'Bearer k' },
    query: { id: 'nope1' }, url: '/player/command/result?id=nope1',
  }, res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.parsed(), { ok: true, result: null });
});
