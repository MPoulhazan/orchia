import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lotResult, type LotStart } from '../server/lotResult.ts';

const start = (over: Partial<LotStart> = {}): LotStart => ({ runId: 'run', n: 2, total: 5, at: 1000, costUsd: 0.5, head: Promise.resolve('a'.repeat(40)), ...over });
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b1c2d3e' + '0'.repeat(33);

test('a done lot carries its commit, duration, cost delta and summary without the marker', () => {
  const r = lotResult('id', start(), HEAD_A, {
    reason: null,
    reply: 'Added row validation with a Zod schema.\n\nLOT 2 DONE',
    checks: [{ kind: 'tests', ok: true }],
    files: 3,
    at: 61_000,
    costUsd: 1.084,
    head: HEAD_B,
  });
  assert.equal(r.state, 'done');
  assert.equal(r.reason, null);
  assert.equal(r.commit, 'b1c2d3e');
  assert.equal(r.durationMs, 60_000);
  assert.equal(r.costUsd, 0.58);
  assert.equal(r.summary, 'Added row validation with a Zod schema.');
  assert.deepEqual(r.checks, [{ kind: 'tests', ok: true }]);
  assert.equal(r.n, 2);
  assert.equal(r.total, 5);
  assert.equal(r.runId, 'run');
});

test('a blocked lot keeps its reason, and no commit when HEAD did not move', () => {
  const r = lotResult('id', start(), HEAD_A, {
    reason: 'needs a schema change',
    reply: 'I stopped before the migration.\n\nLOT 2 BLOCKED: needs a schema change',
    checks: [],
    files: 0,
    at: 2000,
    costUsd: 0.6,
    head: HEAD_A,
  });
  assert.equal(r.state, 'blocked');
  assert.equal(r.reason, 'needs a schema change');
  assert.equal(r.commit, null);
  assert.equal(r.summary, 'I stopped before the migration.');
});

test('no cost when it is unknown or went down (a new conversation), no commit outside git', () => {
  const r = lotResult('id', start({ costUsd: 2 }), null, { reason: '', reply: 'Hm.', checks: [], files: 0, at: 1000, costUsd: 0.1, head: null });
  assert.equal(r.costUsd, null);
  assert.equal(r.commit, null);
  assert.equal(r.state, 'blocked');
  assert.equal(r.reason, '');
  const unknown = lotResult('id', start({ costUsd: null }), null, { reason: null, reply: null, checks: [], files: 0, at: 1000, costUsd: 1, head: null });
  assert.equal(unknown.costUsd, null);
  assert.equal(unknown.summary, null);
});
