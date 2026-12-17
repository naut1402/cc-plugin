// Memory sync: an asset the hub refuses to this token is skipped (not a failure), retried daily or when it changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { due, DENIED, NO_WRITE } from '../scripts/sync.mjs';

test('denied by the token: skipped and retried once a day or when the memory changes', () => {
  const now = Date.parse('2026-12-17T09:00:00Z');
  assert.equal(due(undefined, 'a', now), true, 'new');
  assert.equal(due({ fp: 'a', at: '2026-12-17T08:00:00Z' }, 'b', now), true, 'changed');
  assert.equal(due({ fp: 'a', at: '2026-12-10T08:00:00Z' }, 'a', now), false, 'sent, unchanged');
  assert.equal(due({ fp: 'a', denied: true, at: '2026-12-17T08:00:00Z' }, 'a', now), false, 'denied an hour ago');
  assert.equal(due({ fp: 'a', denied: true, at: '2026-12-16T08:00:00Z' }, 'a', now), true, 'denied over a day ago');
  assert.equal(due({ fp: 'a', denied: true, at: '2026-12-17T08:00:00Z' }, 'b', now), true, 'denied, then changed');
});

test('hub messages: one asset not allowed vs the token cannot write at all', () => {
  const one = ['This token (rakusvn) may not write memory of project rv-forge', 'memory/x is private to machine BOX-A: publish under another name', 'rule/y belongs to machine BOX-B: only it changes who may see it'];
  for (const m of one) assert.ok(DENIED.test(m) && !NO_WRITE.test(m), m);
  for (const m of ['This token (r) lacks scope memory:write', 'hive at https://hub — 401 Unauthorized', 'HTTP 403 Forbidden']) assert.ok(NO_WRITE.test(m), m);
});
