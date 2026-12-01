import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.FIX_CI_HOME = mkdtempSync(join(tmpdir(), 'fix-ci-home-'));
const { guard, checkProblem, controlCommand, isTestFile, onPrompt, onPreToolUse, onStop, MAX_ATTEMPTS } = await import(
  '../plugins/fix-ci/scripts/fix-ci.mjs'
);

test('test files are recognized across ecosystems', () => {
  for (const p of ['src/a.test.ts', 'src/a.spec.js', 'tests/api.py', 'pkg/x_test.go', 'test_api.py', '__tests__/b.js', 'src/FooTest.java'])
    assert.ok(isTestFile(p), p);
  for (const p of ['src/testing.ts', 'src/contest.ts', 'README.md', 'src/latest.ts']) assert.ok(!isTestFile(p), p);
});

test('skipping, isolating or emptying tests is refused, real edits pass', () => {
  assert.ok(guard('Edit', { file_path: 'a.test.ts', old_string: "it('x', () => {", new_string: "it.skip('x', () => {" }));
  assert.ok(guard('Edit', { file_path: 'a.test.ts', old_string: "describe('x'", new_string: "describe.only('x'" }));
  assert.ok(guard('Edit', { file_path: 'tests/test_a.py', old_string: 'def test_a():', new_string: '@pytest.mark.skip\ndef test_a():' }));
  assert.ok(guard('MultiEdit', { file_path: 'x_test.go', edits: [{ old_string: 'func TestA(t *testing.T) {', new_string: 'func TestA(t *testing.T) {\n\tt.Skip()' }] }));
  assert.equal(guard('Edit', { file_path: 'a.test.ts', old_string: 'expect(sum(1, 2)).toBe(4)', new_string: 'expect(sum(1, 2)).toBe(3)' }), null);
  assert.equal(guard('Edit', { file_path: 'a.test.ts', old_string: "it.skip('x'", new_string: "it('x'" }), null);
  assert.equal(guard('Edit', { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }), null);

  const dir = mkdtempSync(join(tmpdir(), 'fix-ci-w-'));
  writeFileSync(join(dir, 'a.test.ts'), "test('a', () => { expect(1).toBe(1) })\n".repeat(10));
  assert.ok(guard('Write', { file_path: 'a.test.ts', content: '' }, dir));
});

test('loosening a CI workflow is refused', () => {
  const file = '.github/workflows/ci.yml';
  assert.ok(guard('Edit', { file_path: file, old_string: '- run: npm test', new_string: '- run: npm test\n  continue-on-error: true' }));
  assert.ok(guard('Edit', { file_path: file, old_string: '- run: npm test', new_string: '- run: npm test || true' }));
  assert.equal(guard('Edit', { file_path: file, old_string: 'node-version: 18', new_string: 'node-version: 20' }), null);
});

test('force push, --no-verify, deleting tests and touching the state are refused', () => {
  for (const command of [
    'git push --force',
    'git push -f origin main',
    'git push origin +main',
    'git push --force-with-lease',
    'git commit --no-verify -m x',
    'rm src/a.test.ts',
    'git rm -r tests/',
    'cat .git/fix-ci.json',
  ])
    assert.ok(guard('Bash', { command }), command);
  for (const command of ['git push', 'git push origin main', 'npm test', 'rm -rf dist', 'git rm src/old.ts', 'git log -f'])
    assert.equal(guard('Bash', { command }), null, command);
});

test('a check must be able to fail', () => {
  for (const c of ['true', 'exit 0', 'echo ok', '', 'npm test || true', 'npm test; exit 0']) assert.ok(checkProblem(c), c);
  for (const c of ['npm test', 'npm run build && npm test', 'pytest tests/test_api.py']) assert.equal(checkProblem(c), null, c);
});

test('control commands are read with or without quotes', () => {
  assert.deepEqual(controlCommand('node "/p/scripts/fix-ci.mjs" check "npm test"'), { verb: 'check', arg: 'npm test' });
  assert.deepEqual(controlCommand("node /p/fix-ci.mjs check 'npm run build && npm test'"), { verb: 'check', arg: 'npm run build && npm test' });
  assert.deepEqual(controlCommand('node /p/fix-ci.mjs start'), { verb: 'start', arg: '' });
  assert.equal(controlCommand('npm test'), null);
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'fix-ci-repo-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'test');
  writeFileSync(join(dir, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return { dir, g };
}

const CHECK = `node -e "process.exit(require('fs').existsSync('fixed') ? 0 : 1)"`;

test('a run: guarded only for its session, held until the check passes and the fix is committed', () => {
  const { dir, g } = repo();
  const session = 'sess-1';
  assert.equal(onPrompt({ prompt: 'hello', cwd: dir, session_id: session }), null);
  assert.equal(onPrompt({ prompt: '/fix-ci the build job', cwd: dir, session_id: session }), null);
  assert.ok(existsSync(join(dir, '.git', 'fix-ci.json')));

  // Another session in the same repository is not affected.
  assert.equal(onPreToolUse({ session_id: 'other', tool_name: 'Bash', tool_input: { command: 'git push -f' }, cwd: dir }), null);
  assert.equal(onStop({ session_id: 'other', cwd: dir }), null);
  assert.equal(
    onPreToolUse({ session_id: session, tool_name: 'Bash', tool_input: { command: 'git push -f' }, cwd: dir }).hookSpecificOutput.permissionDecision,
    'deny',
  );

  // No check yet: held.
  assert.equal(onStop({ session_id: session, cwd: dir }).decision, 'block');

  // A trivial check is refused, a real one recorded.
  assert.equal(onPreToolUse({ session_id: session, tool_name: 'Bash', tool_input: { command: 'node x/fix-ci.mjs check "true"' }, cwd: dir }).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(onPreToolUse({ session_id: session, tool_name: 'Bash', tool_input: { command: `node x/fix-ci.mjs check '${CHECK}'` }, cwd: dir }), null);

  // The check fails: held, with the output.
  const held = onStop({ session_id: session, cwd: dir });
  assert.equal(held.decision, 'block');
  assert.match(held.reason, /attempt 1 of/);

  // Fixed but not committed: asked to commit.
  writeFileSync(join(dir, 'fixed'), '');
  assert.match(onStop({ session_id: session, cwd: dir }).reason, /Commit the fix/);

  // Committed: the run ends and is logged.
  g('add', '.');
  g('commit', '-qm', 'fix');
  const end = onStop({ session_id: session, cwd: dir });
  assert.match(end.systemMessage, /fixed-locally/);
  assert.ok(!existsSync(join(dir, '.git', 'fix-ci.json')));
  const log = readFileSync(join(process.env.FIX_CI_HOME, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = log.at(-1);
  assert.equal(last.outcome, 'fixed-locally');
  assert.equal(last.remote, 'not pushed');
  assert.equal(last.check, CHECK);

  // After the run, nothing is guarded any more.
  assert.equal(onPreToolUse({ session_id: session, tool_name: 'Bash', tool_input: { command: 'git push -f' }, cwd: dir }), null);
  assert.equal(onStop({ session_id: session, cwd: dir }), null);
});

test('a run that keeps failing lets Claude stop after the last attempt', () => {
  const { dir } = repo();
  const session = 'sess-2';
  onPrompt({ prompt: '/fix-ci:fix-ci', cwd: dir, session_id: session });
  onPreToolUse({ session_id: session, tool_name: 'Bash', tool_input: { command: `node x/fix-ci.mjs check '${CHECK}'` }, cwd: dir });
  for (let i = 1; i < MAX_ATTEMPTS; i++) assert.equal(onStop({ session_id: session, cwd: dir }).decision, 'block');
  const end = onStop({ session_id: session, cwd: dir });
  assert.equal(end.decision, undefined);
  assert.match(end.systemMessage, /still fails/);
});

test('stop ends the run at once, with the reason logged', () => {
  const { dir } = repo();
  const session = 'sess-3';
  onPrompt({ prompt: '/fix-ci', cwd: dir, session_id: session });
  onPreToolUse({ session_id: session, tool_name: 'Bash', tool_input: { command: 'node x/fix-ci.mjs stop "needs a CI secret"' }, cwd: dir });
  assert.equal(onStop({ session_id: session, cwd: dir }), null);
  const last = readFileSync(join(process.env.FIX_CI_HOME, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.equal(last.outcome, 'stopped');
  assert.equal(last.reason, 'needs a CI secret');
});

test('session start: reminds of a red CI on the latest commit, once every few hours', async () => {
  const { redCi } = await import('../plugins/fix-ci/scripts/fix-ci.mjs');
  const run = (headSha, status, conclusion, name = 'CI') => ({ headSha, status, conclusion, workflowName: name, url: `u/${name}` });
  assert.equal(redCi([]), null);
  assert.equal(redCi([run('b', 'completed', 'success'), run('a', 'completed', 'failure')]), null, 'fixed since');
  assert.equal(redCi([run('b', 'in_progress', null), run('a', 'completed', 'failure')]), null, 'still running');
  const red = redCi([run('b', 'completed', 'failure', 'Tests'), run('b', 'completed', 'success', 'Lint')]);
  assert.deepEqual(red, { sha: 'b', failed: [{ name: 'Tests', url: 'u/Tests' }] });
  const now = Date.now();
  assert.equal(redCi([run('b', 'completed', 'failure')], { b: now - 60_000 }, now), null, 'just said');
  assert.ok(redCi([run('b', 'completed', 'failure')], { b: now - 7 * 3600_000 }, now), 'said long ago');
  assert.equal(redCi([run('b', 'completed', 'success'), run('b', 'completed', 'failure')]), null, 'a re-run passed');
  assert.equal(redCi([{ ...run('b', 'completed', 'failure', 'Dependabot Updates'), event: 'dynamic' }]), null, 'run by GitHub itself');
});
