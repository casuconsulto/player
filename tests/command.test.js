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
  // oztoken alias: shipped daemons posted that field name
  // (dec 14) and every answer 401'd; alias must store too
  res = await postResult({ oztoken: OZ_TOKEN, id: 'abc124', result });
  assert.strictEqual(res.statusCode, 200);
  res = await getResult({ id: 'abc124' }, { authorization: 'Bearer k' });
  assert.deepStrictEqual(res.parsed().result, result);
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

// ---- agent-presented views (oz dec 14 ~14:06) ----

const VIEW = {
  cmd: '__view', view_id: 'ingest-progress', title: 'pond ingest',
  blocks: [
    { type: 'text', text: 'downloading 12/40' },
    { type: 'progress', label: 'tracks', value: 12, max: 40 },
    { type: 'table', columns: ['track', 'state'],
      rows: [['a', 'done'], ['b', 'fetching']] },
    { type: 'buttons', buttons: [
      { id: 'pause', label: 'pause ingest' },
      { id: 'cancel', label: 'cancel', danger: true }] },
    { type: 'field', field: { id: 'note', label: 'note', type: 'text' } },
  ],
  ttl_secs: 3600,
};

test('view: command key only, schema stored normalized', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  assert.strictEqual(
    (await post({ token: OZ_TOKEN, ...VIEW })).statusCode, 403);
  const res = await post({ ...VIEW, present: true },
    { authorization: 'Bearer k' });
  assert.strictEqual(res.statusCode, 200);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  const entry = body.cmds[0];
  assert.strictEqual(entry.cmd, '__view');
  assert.strictEqual(entry.origin, 'mcp');
  assert.strictEqual(entry.args.view_id, 'ingest-progress');
  assert.strictEqual(entry.args.mode, 'replace', 'mode defaults replace');
  assert.strictEqual(entry.args.ttl_secs, 3600);
  assert.strictEqual(entry.args.present, true);
  assert.strictEqual(entry.args.blocks.length, 5);
  assert.strictEqual(entry.max_age_ms, 900 * 1000,
    'delivery window capped at dialogue ceiling, ttl is panel life');
});

test('view close form needs only view_id', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer k' };
  assert.strictEqual((await post(
    { cmd: '__view', view_id: 'ingest-progress', close: true }, h))
    .statusCode, 200);
  assert.strictEqual((await post(
    { token: OZ_TOKEN, cmd: '__view', view_id: 'x', close: true }))
    .statusCode, 403);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds[0].args,
    { view_id: 'ingest-progress', close: true });
});

test('view validation caps', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer k' };
  const bad = [
    { ...VIEW, view_id: 'Bad Id' },
    { ...VIEW, view_id: '' },
    { ...VIEW, title: '' },
    { ...VIEW, title: 'x'.repeat(201) },
    { ...VIEW, blocks: 'nope' },
    { ...VIEW, blocks: Array.from({ length: 25 },
      () => ({ type: 'text', text: 'x' })) },
    { ...VIEW, blocks: [{ type: 'html', text: '<b>x</b>' }] },
    { ...VIEW, blocks: [{ type: 'text', text: 'x'.repeat(4001) }] },
    { ...VIEW, blocks: [{ type: 'progress', value: 1, max: 0 }] },
    { ...VIEW, blocks: [{ type: 'progress', value: -1, max: 10 }] },
    { ...VIEW, blocks: [{ type: 'progress', percent: 'half' }] },
    { ...VIEW, blocks: [{ type: 'table',
      columns: Array.from({ length: 9 }, (_, i) => 'c' + i), rows: [] }] },
    { ...VIEW, blocks: [{ type: 'table', columns: ['a'],
      rows: Array.from({ length: 101 }, () => ['x']) }] },
    { ...VIEW, blocks: [{ type: 'table', columns: ['a'],
      rows: [['x'.repeat(201)]] }] },
    { ...VIEW, blocks: [{ type: 'table', columns: ['a'],
      rows: [[42]] }] },
    { ...VIEW, blocks: [{ type: 'buttons', buttons: [] }] },
    { ...VIEW, blocks: [{ type: 'buttons', buttons:
      Array.from({ length: 13 }, (_, i) => (
        { id: 'b' + i, label: 'l' })) }] },
    { ...VIEW, blocks: [
      { type: 'buttons', buttons: [{ id: 'a', label: 'l' }] },
      { type: 'buttons', buttons: [{ id: 'a', label: 'l2' }] }] },
    { ...VIEW, blocks: [{ type: 'buttons',
      buttons: [{ id: 'a', label: 'l', danger: 'yes' }] }] },
    { ...VIEW, blocks: [{ type: 'field',
      field: { id: 'a', label: 'l', type: 'choice' } }] },
    { ...VIEW, blocks: [
      { type: 'field', field: { id: 'a', label: 'l', type: 'text' } },
      { type: 'field', field: { id: 'a', label: 'l', type: 'text' } }] },
    { ...VIEW, ttl_secs: 'forever' },
    { ...VIEW, present: 'yes' },
    { ...VIEW, mode: 'prepend' },
    { ...VIEW, mode: 42 },
    { ...VIEW, mode: 'append', title: 'x'.repeat(201) },
    { cmd: '__view', view_id: 'x', close: 'yes' },
    { cmd: '__view', view_id: 'x', close: true, mode: 'prepend' },
  ];
  for (const body of bad) {
    assert.strictEqual((await post(body, h)).statusCode, 400,
      JSON.stringify(body).slice(0, 80));
  }
  // percent progress + ttl clamp + defaults
  const res = await post({ cmd: '__view', view_id: 'v1', title: 't',
    blocks: [{ type: 'progress', percent: 150 }], ttl_secs: 999999 }, h);
  assert.strictEqual(res.statusCode, 200);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.strictEqual(body.cmds[0].args.blocks[0].percent, 100);
  assert.strictEqual(body.cmds[0].args.ttl_secs, 86400);
  assert.strictEqual(body.cmds[0].args.present, undefined,
    'omitted present stays omitted (append preserves daemon-side)');
});

test('view mode append passes through, title optional', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer k' };
  // append: no title/ttl/present needed, none invented
  const res = await post({ cmd: '__view', view_id: 'log',
    mode: 'append', blocks: [{ type: 'text', text: 'one more line' }] }, h);
  assert.strictEqual(res.statusCode, 200);
  // explicit replace + title still fine
  assert.strictEqual((await post({ ...VIEW, mode: 'replace' }, h))
    .statusCode, 200);
  // replace without title still refused
  assert.strictEqual((await post({ cmd: '__view', view_id: 'log',
    blocks: [{ type: 'text', text: 'x' }] }, h)).statusCode, 400);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds[0].args, {
    view_id: 'log', mode: 'append',
    blocks: [{ type: 'text', text: 'one more line' }],
  });
  assert.strictEqual(body.cmds[1].args.mode, 'replace');
  assert.strictEqual(body.cmds[1].args.title, 'pond ingest');
});

test('hub: command key only, action/reason normalized', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer ' + 'k' };
  assert.strictEqual((await post(
    { token: OZ_TOKEN, cmd: '__hub', action: 'update' }))
    .statusCode, 403, 'oz token cannot trigger hub lifecycle');
  const res = await post(
    { cmd: '__hub', action: 'update', reason: 'new build',
      target: 'desktop', junk: true }, h);
  assert.strictEqual(res.statusCode, 200);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  const entry = body.cmds[0];
  assert.strictEqual(entry.cmd, '__hub');
  assert.strictEqual(entry.origin, 'mcp');
  assert.deepStrictEqual(entry.args,
    { action: 'update', reason: 'new build' },
    'only contract keys survive');
  assert.strictEqual(entry.max_age_ms, 900 * 1000,
    'delivery window at dialogue ceiling');
});

test('hub validation caps', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer ' + 'k' };
  for (const bad of [
    { cmd: '__hub' },
    { cmd: '__hub', action: 'explode' },
    { cmd: '__hub', action: 'reload', reason: 42 },
    { cmd: '__hub', action: 'reload', reason: 'x'.repeat(501) },
  ]) {
    assert.strictEqual((await post(bad, h)).statusCode, 400,
      JSON.stringify(bad).slice(0, 60));
  }
  assert.strictEqual((await post(
    { cmd: '__hub', action: 'reload' }, h)).statusCode, 200);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds[0].args, { action: 'reload' });
});

// ---- remote diagnostics (dec 16, 2026) ----

test('diagnostics: command key only, defaults stored', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer ' + 'k' };
  assert.strictEqual(handler.DIAGNOSTICS_CMD, '__diagnostics');
  assert.deepStrictEqual(handler.validDiagnostics({}),
    { log_lines: 60, audit_limit: 30, errors_only: false });
  assert.strictEqual(handler.validDiagnostics(null), null);
  assert.strictEqual((await post(
    { token: OZ_TOKEN, cmd: '__diagnostics' })).statusCode, 403,
    'oz token cannot pull daemon diagnostics');
  const res = await post(
    { cmd: '__diagnostics', target: 'desktop', junk: true }, h);
  assert.strictEqual(res.statusCode, 200);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  const entry = body.cmds[0];
  assert.strictEqual(entry.cmd, '__diagnostics');
  assert.strictEqual(entry.origin, 'mcp');
  assert.deepStrictEqual(entry.args,
    { log_lines: 60, audit_limit: 30, errors_only: false },
    'defaults stored, only contract keys survive');
  assert.strictEqual(entry.max_age_ms, 300 * 1000,
    'daemon may be slow to poll; read-only query');
});

test('diagnostics args clamp to caps', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer ' + 'k' };
  await post({ cmd: '__diagnostics', log_lines: 999,
    audit_limit: 101, errors_only: true }, h);
  await post({ cmd: '__diagnostics', log_lines: -5,
    audit_limit: -1 }, h);
  await post({ cmd: '__diagnostics', log_lines: 0,
    audit_limit: 100 }, h);
  await post({ cmd: '__diagnostics', log_lines: 200,
    audit_limit: 0 }, h);
  const body = (await get({ oztoken: OZ_TOKEN })).parsed();
  assert.deepStrictEqual(body.cmds.map((c) => c.args), [
    { log_lines: 200, audit_limit: 100, errors_only: true },
    { log_lines: 0, audit_limit: 0, errors_only: false },
    { log_lines: 0, audit_limit: 100, errors_only: false },
    { log_lines: 200, audit_limit: 0, errors_only: false },
  ]);
});

test('diagnostics bad types are 400', async () => {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  const h = { authorization: 'Bearer ' + 'k' };
  for (const bad of [
    { cmd: '__diagnostics', log_lines: '60' },
    { cmd: '__diagnostics', log_lines: 60.5 },
    { cmd: '__diagnostics', log_lines: true },
    { cmd: '__diagnostics', log_lines: null },
    { cmd: '__diagnostics', log_lines: [60] },
    { cmd: '__diagnostics', audit_limit: '30' },
    { cmd: '__diagnostics', audit_limit: 1.5 },
    { cmd: '__diagnostics', audit_limit: false },
    { cmd: '__diagnostics', audit_limit: null },
    { cmd: '__diagnostics', errors_only: 'yes' },
    { cmd: '__diagnostics', errors_only: 1 },
    { cmd: '__diagnostics', errors_only: 0 },
    { cmd: '__diagnostics', errors_only: null },
  ]) {
    assert.strictEqual((await post(bad, h)).statusCode, 400,
      JSON.stringify(bad));
  }
});

test('result cap: diagnostics payload >16KB up to 96KB, refused above',
  async () => {
    seed();
    process.env.PLAYER_COMMAND_KEY = 'k';
    // ascii blob, so json chars == bytes; size the whole
    // stored result to an exact total.
    const sized = (total) => {
      const overhead = JSON.stringify(
        { kind: 'diagnostics', blob: '' }).length;
      return { kind: 'diagnostics',
        blob: 'x'.repeat(total - overhead) };
    };
    const atCap = sized(96 * 1024);
    assert.strictEqual(JSON.stringify(atCap).length, 96 * 1024);
    assert.ok(JSON.stringify(atCap).length > 16 * 1024,
      'past the old 16KB cap');
    let res = await postResult(
      { token: OZ_TOKEN, id: 'diag1', result: atCap });
    assert.strictEqual(res.statusCode, 200);
    res = await getResult({ id: 'diag1' },
      { authorization: 'Bearer k' });
    assert.strictEqual(res.parsed().result.blob.length,
      atCap.blob.length);
    res = await postResult({ token: OZ_TOKEN, id: 'diag2',
      result: sized(96 * 1024 + 1) });
    assert.strictEqual(res.statusCode, 400, 'one byte over refused');
  });

// play-playlist (dec 16 2026, tcpbot :music playlist start)
test('play-playlist arg validation + queue delivery', async () => {
  seed();
  const t = { token: OZ_TOKEN };
  assert.strictEqual((await post({ ...t, cmd: 'play-playlist' })).statusCode, 400);
  assert.strictEqual((await post({ ...t, cmd: 'play-playlist', playlist_id: '' })).statusCode, 400);
  assert.strictEqual((await post({ ...t, cmd: 'play-playlist', playlist_id: 'x'.repeat(129) })).statusCode, 400);
  assert.strictEqual((await post({ ...t, cmd: 'play-playlist', playlist_id: 'sys:all', shuffle: 'yes' })).statusCode, 400);
  const ok = await post({ ...t, cmd: 'play-playlist', playlist_id: 'sys:suno', title: 'suno', shuffle: true });
  assert.strictEqual(ok.statusCode, 200);
  const got = await get({ oztoken: OZ_TOKEN });
  const entry = got.parsed().cmds.find((c) => c.cmd === 'play-playlist');
  assert.deepStrictEqual(entry.args,
    { playlist_id: 'sys:suno', title: 'suno', name: 'suno', shuffle: true });
  // tcpbot shape: cmd 'playlist' + name (dec 16 2026)
  const alias = await post({ ...t, cmd: 'playlist', playlist_id: 'sys:all', name: 'all tracks' });
  assert.strictEqual(alias.statusCode, 200);
  const got2 = await get({ oztoken: OZ_TOKEN });
  const entry2 = got2.parsed().cmds.find((c) => c.cmd === 'playlist');
  assert.deepStrictEqual(entry2.args,
    { playlist_id: 'sys:all', title: 'all tracks', name: 'all tracks' });
});

// ---- deck proposal / phone / bus verbs (dec 17, 2026) ----
// casu-mcp posts these with the command key, target desktop,
// args both nested and flattened; ingress reads the flat
// fields. before this, all five fell to 'unknown command'.

const HASH64 = 'a'.repeat(64);

function deckSeed() {
  seed();
  process.env.PLAYER_COMMAND_KEY = 'k';
  return { authorization: 'Bearer k' };
}

test('local proposal: key only, origin mcp, args normalized',
  async () => {
    const h = deckSeed();
    const proposal = {
      id: 'req-1', proposal_kind: 'exec', title: 'run thing',
      scope_summary: 'does the thing',
      approve_url: 'https://approve.example.test/p/req-1',
      expires_at: new Date(Date.now() + 600e3).toISOString(),
    };
    assert.strictEqual((await post(
      { token: OZ_TOKEN, cmd: '__local_proposal', ...proposal }))
      .statusCode, 403, 'oz token cannot post a proposal');
    // exact casu-mcp poster shape: nested args + flattened
    const res = await post({
      cmd: '__local_proposal', args: proposal,
      target: 'desktop', ...proposal, junk: true,
    }, h);
    assert.strictEqual(res.statusCode, 200);
    const entry = (await get({ oztoken: OZ_TOKEN })).parsed().cmds[0];
    assert.strictEqual(entry.cmd, '__local_proposal');
    assert.strictEqual(entry.origin, 'mcp');
    assert.deepStrictEqual(entry.args, proposal,
      'only contract keys survive, nested copy dropped');
    assert.strictEqual(entry.max_age_ms, 600 * 1000,
      'expires delta clamped into 30..900s delivery window');
  });

test('local proposal: timeout clamp, null expires, defaults',
  async () => {
    const h = deckSeed();
    const base = {
      cmd: '__local_proposal', id: 'r', title: 't',
      scope_summary: 's', approve_url: 'https://x.example.test/',
    };
    await post({ ...base, id: 'a', timeout_secs: 5,
      expires_at: null }, h);
    await post({ ...base, id: 'b', timeout_secs: 99999 }, h);
    await post({ ...base, id: 'c' }, h);
    await post({ ...base, id: 'd',
      expires_at: new Date(Date.now() + 10e3).toISOString() }, h);
    const cmds = (await get({ oztoken: OZ_TOKEN })).parsed().cmds;
    assert.deepStrictEqual(cmds.map((c) => c.max_age_ms),
      [30e3, 900e3, 300e3, 30e3]);
    assert.strictEqual(cmds[0].args.timeout_secs, 30);
    assert.strictEqual(cmds[0].args.expires_at, undefined,
      'null expires_at normalizes to absent');
    assert.strictEqual(cmds[2].args.proposal_kind, undefined,
      'absent kind stays absent (daemon defaults grant)');
  });

test('local proposal bad args are 400', async () => {
  const h = deckSeed();
  const base = {
    cmd: '__local_proposal', id: 'r', title: 't',
    scope_summary: 's', approve_url: 'https://x.example.test/',
  };
  for (const bad of [
    { ...base, id: undefined },
    { ...base, id: '' },
    { ...base, id: 'x'.repeat(129) },
    { ...base, title: '' },
    { ...base, title: 'x'.repeat(201) },
    { ...base, scope_summary: '' },
    { ...base, scope_summary: 'x'.repeat(4001) },
    { ...base, approve_url: 'http://x.example.test/' },
    { ...base, approve_url: 'not a url' },
    { ...base, approve_url: 'https://' + 'x'.repeat(500) },
    { ...base, proposal_kind: 'whatever' },
    { ...base, expires_at: 'tomorrow' },
    { ...base, expires_at: '2026-12-17 01:00:00' },
    { ...base, timeout_secs: '300' },
    { ...base, timeout_secs: 60.5 },
    { ...base, timeout_secs: true },
  ]) {
    assert.strictEqual((await post(bad, h)).statusCode, 400,
      JSON.stringify(bad).slice(0, 80));
  }
  assert.strictEqual(handler.validLocalProposal(null), null);
});

test('local proposal clear: key only, resolution enum', async () => {
  const h = deckSeed();
  assert.strictEqual((await post({
    token: OZ_TOKEN, cmd: '__local_proposal_clear',
    id: 'req-1', resolution: 'approved',
  })).statusCode, 403);
  const res = await post({
    cmd: '__local_proposal_clear',
    args: { id: 'req-1', resolution: 'approved' },
    target: 'desktop', id: 'req-1', resolution: 'approved',
    junk: 1,
  }, h);
  assert.strictEqual(res.statusCode, 200);
  const entry = (await get({ oztoken: OZ_TOKEN })).parsed().cmds[0];
  assert.strictEqual(entry.origin, 'mcp');
  assert.deepStrictEqual(entry.args,
    { id: 'req-1', resolution: 'approved' });
  assert.strictEqual(entry.max_age_ms, 300 * 1000);
  for (const resolution of ['denied', 'expired', 'answered',
    'resolved']) {
    assert.strictEqual((await post({
      cmd: '__local_proposal_clear', id: 'r', resolution,
    }, h)).statusCode, 200, resolution);
  }
  for (const bad of [
    { cmd: '__local_proposal_clear', resolution: 'approved' },
    { cmd: '__local_proposal_clear', id: 'r' },
    { cmd: '__local_proposal_clear', id: 'r', resolution: 'meh' },
    { cmd: '__local_proposal_clear', id: 'r',
      resolution: 'x'.repeat(33) },
  ]) {
    assert.strictEqual((await post(bad, h)).statusCode, 400,
      JSON.stringify(bad));
  }
});

test('phone answer: key only, hash bound, nulls normalized',
  async () => {
    const h = deckSeed();
    // exact deck_cards forward shape (other_kind/text null)
    const args = {
      card_id: 'cmd-1', card_hash: HASH64.toUpperCase(),
      decision: 'yes', other_kind: null, text: null, answers: {},
    };
    assert.strictEqual((await post(
      { token: OZ_TOKEN, cmd: '__phone_answer', ...args }))
      .statusCode, 403, 'remote cannot answer as the phone');
    const res = await post({
      cmd: '__phone_answer', args, target: 'desktop', ...args,
      junk: true,
    }, h);
    assert.strictEqual(res.statusCode, 200);
    const entry = (await get({ oztoken: OZ_TOKEN })).parsed().cmds[0];
    assert.strictEqual(entry.origin, 'mcp');
    assert.deepStrictEqual(entry.args, {
      card_id: 'cmd-1', card_hash: HASH64,
      decision: 'yes', answers: {},
    }, 'hash lowercased, nulls dropped, only contract keys');
    assert.strictEqual(entry.max_age_ms, 300 * 1000);
    // other + text + answers object
    const res2 = await post({
      cmd: '__phone_answer', card_id: 'cmd-2', card_hash: HASH64,
      decision: 'other', other_kind: 'yes-and', text: 'and also',
      answers: { q1: 'hi', q2: { decision: 'other', text: 'x' } },
    }, h);
    assert.strictEqual(res2.statusCode, 200);
    const entry2 = (await get({ oztoken: OZ_TOKEN })).parsed().cmds[0];
    assert.deepStrictEqual(entry2.args.answers,
      { q1: 'hi', q2: { decision: 'other', text: 'x' } });
  });

test('phone answer bad args are 400', async () => {
  const h = deckSeed();
  const base = {
    cmd: '__phone_answer', card_id: 'c', card_hash: HASH64,
    decision: 'yes',
  };
  for (const bad of [
    { ...base, card_id: undefined },
    { ...base, card_id: '' },
    { ...base, card_hash: undefined },
    { ...base, card_hash: 'abc' },
    { ...base, card_hash: 'g'.repeat(64) },
    { ...base, decision: 'maybe' },
    { ...base, other_kind: 'x'.repeat(33) },
    { ...base, text: 'x'.repeat(4001) },
    { ...base, text: 42 },
    { ...base, answers: [] },
    { ...base, answers: { q: { nested: { deep: 1 } } } },
    { ...base, answers: Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => ['q' + i, 'v'])) },
  ]) {
    assert.strictEqual((await post(bad, h)).statusCode, 400,
      JSON.stringify(bad).slice(0, 80));
  }
});

test('phone pause: key only, card_id + paused, hash optional',
  async () => {
    const h = deckSeed();
    assert.strictEqual((await post({
      token: OZ_TOKEN, cmd: '__phone_pause',
      card_id: 'cmd-1', paused: true,
    })).statusCode, 403);
    // exact deck_cards shape: no card_hash
    const res = await post({
      cmd: '__phone_pause',
      args: { card_id: 'cmd-1', paused: true },
      target: 'desktop', card_id: 'cmd-1', paused: true,
    }, h);
    assert.strictEqual(res.statusCode, 200);
    const entry = (await get({ oztoken: OZ_TOKEN })).parsed().cmds[0];
    assert.strictEqual(entry.origin, 'mcp');
    assert.deepStrictEqual(entry.args,
      { card_id: 'cmd-1', paused: true });
    assert.strictEqual(entry.max_age_ms, 300 * 1000);
    for (const bad of [
      { cmd: '__phone_pause', paused: true },
      { cmd: '__phone_pause', card_id: 'c' },
      { cmd: '__phone_pause', card_id: 'c', paused: 'yes' },
      { cmd: '__phone_pause', card_id: 'c', paused: true,
        card_hash: 'nope' },
    ]) {
      assert.strictEqual((await post(bad, h)).statusCode, 400,
        JSON.stringify(bad));
    }
  });

test('bus enroll: key only, token length band', async () => {
  const h = deckSeed();
  const token = 't'.repeat(32);
  assert.strictEqual((await post({
    token: OZ_TOKEN, cmd: '__bus_enroll', bus_token: token,
  })).statusCode, 403, 'remote cannot enroll a bus token');
  const res = await post({
    cmd: '__bus_enroll', args: { bus_token: token },
    target: 'desktop', bus_token: token, junk: 1,
  }, h);
  assert.strictEqual(res.statusCode, 200);
  const entry = (await get({ oztoken: OZ_TOKEN })).parsed().cmds[0];
  assert.strictEqual(entry.origin, 'mcp');
  assert.deepStrictEqual(entry.args, { bus_token: token });
  assert.strictEqual(entry.max_age_ms, 300 * 1000);
  for (const bad of [
    { cmd: '__bus_enroll' },
    { cmd: '__bus_enroll', bus_token: 'short' },
    { cmd: '__bus_enroll', bus_token: 'x'.repeat(257) },
    { cmd: '__bus_enroll', bus_token: 42 },
  ]) {
    assert.strictEqual((await post(bad, h)).statusCode, 400,
      JSON.stringify(bad).slice(0, 60));
  }
});
