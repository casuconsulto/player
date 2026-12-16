// session targeting (dec 13, 2026): registry resolution + delivery
// partitioning, pure functions from api/player/_sessions.js.
const test = require('node:test');
const assert = require('node:assert');
const s = require('../api/player/_sessions');

const reg = {
  'sid-desktop': { label: 'desktop-remote', device_class: 'desktop', last_seen: '2026-12-13T21:00:00Z', poll_seen: '2026-12-13T21:01:00Z' },
  'sid-phone': { label: 'mobile', device_class: 'mobile', last_seen: '2026-12-13T21:02:00Z', poll_seen: '2026-12-13T21:02:00Z' },
};

test('class target resolves most recent of class', () => {
  assert.deepStrictEqual(s.resolveTarget(reg, 'desktop'), { sid: 'sid-desktop' });
  assert.deepStrictEqual(s.resolveTarget(reg, 'mobile'), { sid: 'sid-phone' });
});
test('absent target = most recently active overall', () => {
  assert.deepStrictEqual(s.resolveTarget(reg, undefined), { sid: 'sid-phone' });
});
test('sid target + broadcast + unresolved', () => {
  assert.deepStrictEqual(s.resolveTarget(reg, 'sid-desktop'), { sid: 'sid-desktop' });
  assert.deepStrictEqual(s.resolveTarget(reg, 'broadcast'), { broadcast: true });
  assert.deepStrictEqual(s.resolveTarget(reg, 'web'), { unresolved: 'web' });
  assert.deepStrictEqual(s.resolveTarget({}, undefined), { unresolved: null });
});
test('delivery partitioning: desktop command never lands on phone', () => {
  const entry = { target_sid: 'sid-desktop' };
  assert.strictEqual(s.deliverableTo(entry, 'sid-desktop', 'desktop'), true);
  assert.strictEqual(s.deliverableTo(entry, 'sid-phone', 'mobile'), false);
  assert.strictEqual(s.deliverableTo({ broadcast: true }, 'sid-phone', 'mobile'), true);
  assert.strictEqual(s.deliverableTo({ unresolved: 'desktop' }, 'sid-new', 'desktop'), true);
  assert.strictEqual(s.deliverableTo({ unresolved: 'desktop' }, 'sid-phone', 'mobile'), false);
  assert.strictEqual(s.deliverableTo({ unresolved: null }, 'sid-phone', 'mobile'), true);
});
test('untagged class by ua heuristic', () => {
  assert.strictEqual(s.cleanClass(undefined, 'Mozilla iPhone'), 'mobile');
  assert.strictEqual(s.cleanClass(undefined, 'Mozilla Windows'), 'web');
  assert.strictEqual(s.cleanClass('desktop', 'Mozilla iPhone'), 'desktop');
});
