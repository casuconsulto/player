// service/migrate-kv.js — one-shot upstash player:* -> store file.
// env KV_REST_API_URL/KV_REST_API_TOKEN (read), PLAYER_STORE_FILE (write).
// prints counts only, never values. run during cutover window.
'use strict';

const fs = require('fs');

async function kv(cmd) {
  const url = (process.env.KV_REST_API_URL || '').replace(/\/$/, '');
  const token = process.env.KV_REST_API_TOKEN || '';
  if (!url || !token) throw new Error('kv env not set');
  const r = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([cmd]),
  });
  const data = await r.json();
  return data[0].result;
}

async function main() {
  const out = {};
  const plays = await kv(['LRANGE', 'player:plays', '0', '-1']);
  if (Array.isArray(plays) && plays.length) out['player:plays'] = { v: plays, exp: null };
  const ids = await kv(['LRANGE', 'player:playlist_ids', '0', '-1']);
  if (Array.isArray(ids) && ids.length) {
    out['player:playlist_ids'] = { v: ids, exp: null };
    for (const id of ids) {
      const raw = await kv(['GET', `player:playlist:${id}`]);
      if (raw) out[`player:playlist:${id}`] = { v: raw, exp: null };
    }
  }
  // sessions/now/cmd are ephemeral: deliberately not migrated, devices
  // re-login / re-heartbeat / re-send. plays + playlists are the record.
  const file = process.env.PLAYER_STORE_FILE;
  if (!file) throw new Error('PLAYER_STORE_FILE not set');
  fs.writeFileSync(file + '.tmp', JSON.stringify(out));
  fs.renameSync(file + '.tmp', file);
  console.log(`migrated plays=${plays ? plays.length : 0} playlists=${ids ? ids.length : 0}`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
