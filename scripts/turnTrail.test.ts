import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TRAIL_MAX, addStep, emptyTrail, trailStep } from '../server/turnTrail.ts';

// The turn's activity trail (live card lot 4): counts for files, the command for shell steps.

const run = (calls: [string, any, boolean?][]) =>
  calls.reduce((t, [tool, input, failed]) => {
    const step = trailStep(tool, input, failed === true);
    return step ? addStep(t, step) : t;
  }, emptyTrail());

test('the example: read, edit, a failing test, a fix, a passing test', () => {
  const t = run([
    ['Read', { file_path: 'C:/p/a.ts' }], ['Read', { file_path: 'C:/p/b.ts' }], ['Grep', { pattern: 'x' }],
    ['Edit', { file_path: 'C:/p/a.ts' }], ['Write', { file_path: 'C:/p/c.ts' }],
    ['Bash', { command: 'npm test' }, true],
    ['Edit', { file_path: 'C:/p/a.ts' }],
    ['Bash', { command: 'npm test' }],
  ]);
  assert.deepEqual(t.entries.map((e) => [e.kind, e.count, e.label, e.ok]), [
    ['read', 2, null, null], ['search', 1, null, null], ['edit', 2, null, null],
    ['run', 1, 'npm test', false], ['edit', 1, null, null], ['run', 1, 'npm test', true],
  ]);
});

test('no file path ever goes in the trail', () => {
  const t = run([['Read', { file_path: 'C:/Users/me/secret-project/.env' }], ['Edit', { file_path: 'C:/Users/me/x.ts' }]]);
  assert.equal(JSON.stringify(t).includes('Users'), false);
});

test('the same command with the same outcome merges; a connector shows its server; asking tools are skipped', () => {
  const t = run([
    ['Bash', { command: 'npm test' }, true], ['Bash', { command: 'npm test' }, true],
    ['mcp__github__create_issue', {}], ['mcp__github__list_issues', {}],
    ['AskUserQuestion', {}], ['TodoWrite', {}],
    ['Bash', { command: 'git status\ngit diff' }],
  ]);
  assert.deepEqual(t.entries.map((e) => [e.kind, e.count, e.label]), [['run', 2, 'npm test'], ['use', 2, 'github'], ['run', 1, 'git status']]);
});

test('past the limit, the oldest steps are counted as dropped', () => {
  const calls: [string, any, boolean?][] = [];
  for (let i = 0; i < TRAIL_MAX + 3; i++) calls.push(['Bash', { command: `step ${i}` }]);
  const t = run(calls);
  assert.equal(t.entries.length, TRAIL_MAX);
  assert.equal(t.dropped, 3);
  assert.equal(t.entries[0].label, 'step 3');
});
