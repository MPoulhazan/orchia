#!/usr/bin/env node
/**
 * fix-ci: the code behind the plugin's guardrails.
 *
 * Called two ways:
 * - `fix-ci.mjs hook`: by Claude Code for UserPromptSubmit, PreToolUse and Stop, with the
 *   hook's JSON on stdin.
 * - `fix-ci.mjs start|check|stop|status|report`: by Claude (or you) from a shell. The hook
 *   sees these commands first (it knows the session, the script does not), records the
 *   change, and the script then prints where the run stands.
 *
 * Nothing happens outside a run: a session without one pays one file check per hook.
 * A run belongs to one session and one git repository. Its state sits in the repository's
 * git directory (never committed), and a pointer to it in ~/.claude/fix-ci/active.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_ATTEMPTS = 3;
const CHECK_TIMEOUT_MS = 14 * 60 * 1000;
const SCRIPT = fileURLToPath(import.meta.url);

const home = () => process.env.FIX_CI_HOME || join(homedir(), '.claude', 'fix-ci');
const logFile = () => join(home(), 'runs.jsonl');
const marker = (session) => join(home(), 'active', String(session).replace(/[^\w-]/g, '_'));

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The run of this session, if it has one. */
function activeRun(session) {
  const m = marker(session);
  if (!existsSync(m)) return null;
  const file = readFileSync(m, 'utf8').trim();
  const state = readJson(file);
  if (!state || state.session !== session) {
    rmSync(m, { force: true });
    return null;
  }
  return { file, state };
}

function save(run) {
  writeFileSync(run.file, JSON.stringify(run.state, null, 2));
}

function finish(run, outcome, extra = {}) {
  const record = {
    ...run.state,
    ...extra,
    outcome,
    ended: new Date().toISOString(),
    headAfter: git(run.state.root, ['rev-parse', 'HEAD']),
  };
  mkdirSync(home(), { recursive: true });
  appendFileSync(logFile(), JSON.stringify(record) + '\n');
  rmSync(run.file, { force: true });
  rmSync(marker(run.state.session), { force: true });
  return record;
}

export function startRun(cwd, session) {
  const existing = activeRun(session);
  if (existing) return { run: existing };
  const gitDir = git(cwd, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return { error: '/fix-ci works inside a git repository, and this folder is not one.' };
  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  const file = join(gitDir, 'fix-ci.json');
  const previous = readJson(file);
  if (previous) finish({ file, state: previous }, 'abandoned');
  const run = {
    file,
    state: {
      session,
      root,
      repo: basename(root),
      branch: git(cwd, ['branch', '--show-current']),
      headBefore: git(cwd, ['rev-parse', 'HEAD']),
      started: new Date().toISOString(),
      check: null,
      checkHistory: [],
      attempts: 0,
      nudges: 0,
    },
  };
  save(run);
  mkdirSync(dirname(marker(session)), { recursive: true });
  writeFileSync(marker(session), file);
  return { run };
}

// ---------------------------------------------------------------------------
// Guardrails

const TEST_PATH =
  /(^|[\\/])(tests?|__tests__|specs?)[\\/]|[._-](test|spec)s?\.[a-z0-9]+$|(^|[\\/])test_[^\\/]+\.py$|_test\.(go|py|rb|exs?)$|Tests?\.(java|kt|cs)$/i;
const SKIP_MARK =
  /\.(skip|only)\s*\(|\b(xit|xdescribe|xtest)\s*\(|\btest\.todo\s*\(|@pytest\.mark\.(skip|xfail)|@unittest\.skip|\bt\.Skip(Now|f)?\s*\(|#\[ignore\]|@Disabled\b|@Ignore\b/g;
const WORKFLOW = /(^|[\\/])\.github[\\/]workflows[\\/][^\\/]+\.ya?ml$|(^|[\\/])\.gitlab-ci\.ya?ml$/i;
const CI_SOFTENER = /continue-on-error:\s*true|allow_failure:\s*true|\|\|\s*(true|exit\s+0)\b/g;

const count = (re, text) => (String(text ?? '').match(re) || []).length;

export const isTestFile = (path) => TEST_PATH.test(String(path).replace(/\\/g, '/'));

/** Why a tool call would weaken the CI instead of fixing it, or null. */
export function guard(tool, input, cwd) {
  if (tool === 'Bash') {
    const cmd = String(input.command ?? '');
    if (/fix-ci\.json/.test(cmd)) return 'The run state is kept by fix-ci itself. Use the fix-ci.mjs commands.';
    if (/\bgit\b[^\n]*\bpush\b/.test(cmd) && /(\s--force(-with-lease)?\b|\s-f\b|\s\+\S)/.test(cmd))
      return 'No force push during /fix-ci: push the fix on top of the branch.';
    if (/--no-verify\b/.test(cmd)) return 'No --no-verify during /fix-ci: the hooks are part of the check.';
    if (/(^|[;&|\s])(git\s+rm|rm|del|Remove-Item|rmdir|unlink)\s/.test(cmd)) {
      const touched = cmd.split(/\s+/).filter((t) => !t.startsWith('-') && isTestFile(t.replace(/^['"]|['"]$/g, '')));
      if (touched.length) return `Deleting tests is not a fix (${touched.join(', ')}). Make them pass, or stop the run and ask.`;
    }
    return null;
  }
  const file = String(input.file_path ?? '');
  if (/fix-ci\.json$/.test(file)) return 'The run state is kept by fix-ci itself.';
  let before = '';
  let after = '';
  if (tool === 'Edit') {
    before = input.old_string;
    after = input.new_string;
  } else if (tool === 'MultiEdit') {
    for (const e of input.edits ?? []) {
      before += `${e.old_string}\n`;
      after += `${e.new_string}\n`;
    }
  } else if (tool === 'Write') {
    const path = isAbsolute(file) ? file : resolve(cwd, file);
    before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    after = input.content;
  } else return null;
  if (isTestFile(file) && count(SKIP_MARK, after) > count(SKIP_MARK, before))
    return 'Skipping or isolating a test is not a fix. Make it pass, or stop the run and ask.';
  if (isTestFile(file) && tool === 'Write' && before.length > 200 && String(after).trim().length < before.length / 4)
    return 'This would empty a test file. Make its tests pass, or stop the run and ask.';
  if (WORKFLOW.test(file) && count(CI_SOFTENER, after) > count(CI_SOFTENER, before))
    return 'Letting a CI step fail silently is not a fix. Fix the step, or stop the run and ask.';
  return null;
}

const TRIVIAL = /^(true|:|exit(\s+0)?|echo\b.*|)$/i;

export function checkProblem(cmd) {
  const c = cmd.trim();
  if (TRIVIAL.test(c)) return 'This check proves nothing. Record the command that fails in CI, such as `npm test`.';
  if (/\|\|\s*(true|:|exit\s+0)\b|;\s*exit\s+0\s*$/.test(c)) return 'The check must be able to fail: remove the `|| true` or `exit 0`.';
  return null;
}

/** `node …/fix-ci.mjs check "npm test"` → { verb: 'check', arg: 'npm test' }. */
export function controlCommand(cmd) {
  const m = String(cmd).match(/fix-ci\.mjs["']?\s+(start|check|stop)\b\s*([\s\S]*)$/);
  if (!m) return null;
  let arg = m[2].trim();
  const q = arg[0];
  if ((q === '"' || q === "'") && arg.endsWith(q) && arg.length > 1) arg = arg.slice(1, -1);
  return { verb: m[1], arg };
}

// ---------------------------------------------------------------------------
// The check

function shell() {
  if (process.platform !== 'win32') return true;
  const fromEnv = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const where = spawnSync('where', ['git'], { encoding: 'utf8' });
  const gitExe = (where.stdout || '').split(/\r?\n/)[0];
  if (gitExe) {
    const bash = join(dirname(dirname(gitExe)), 'bin', 'bash.exe');
    if (existsSync(bash)) return bash;
  }
  return true;
}

export function runCheck(cmd, cwd) {
  const r = spawnSync(cmd, { cwd, shell: shell(), encoding: 'utf8', timeout: CHECK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.split(/\r?\n/).slice(-60).join('\n').slice(-4000);
  return { ok: r.status === 0, status: r.status, timedOut: r.error?.code === 'ETIMEDOUT', out };
}

function remoteCi(root) {
  const sha = git(root, ['rev-parse', 'HEAD']);
  if (!git(root, ['branch', '-r', '--contains', sha])) return { remote: 'not pushed' };
  const r = spawnSync('gh', ['run', 'list', '--commit', sha, '--json', 'name,status,conclusion,url'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (r.status !== 0) return { remote: 'unknown' };
  let runs = [];
  try {
    runs = JSON.parse(r.stdout || '[]');
  } catch {
    return { remote: 'unknown' };
  }
  if (!runs.length) return { remote: 'no run' };
  const failed = runs.filter((x) => x.status === 'completed' && !['success', 'skipped', 'neutral'].includes(x.conclusion));
  if (failed.length) return { remote: 'failure', failed: failed.map((x) => `${x.name}: ${x.url}`) };
  if (runs.some((x) => x.status !== 'completed')) return { remote: 'running' };
  return { remote: 'success' };
}

// ---------------------------------------------------------------------------
// Hook handlers. Each returns the JSON to print, or null.

const deny = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `fix-ci: ${reason}` },
});
const block = (reason) => ({ decision: 'block', reason: `fix-ci: ${reason}` });
const say = (msg) => ({ systemMessage: `fix-ci: ${msg}` });
const ctl = (verb, arg = '') => `node "${SCRIPT.replace(/\\/g, '/')}" ${verb}${arg ? ` ${arg}` : ''}`;

export function onPrompt(input) {
  if (!/^\s*\/(fix-ci:)?fix-ci(\s|$)/.test(String(input.prompt ?? ''))) return null;
  const { error } = startRun(input.cwd, input.session_id);
  return error ? { decision: 'block', reason: error } : null;
}

export function onPreToolUse(input) {
  const { session_id: session, tool_name: tool, tool_input: ti = {}, cwd } = input;
  const control = tool === 'Bash' ? controlCommand(ti.command) : null;
  if (control?.verb === 'start') {
    const { error } = startRun(cwd, session);
    return error ? deny(error) : null;
  }
  const run = activeRun(session);
  if (!run) return null;
  if (control?.verb === 'check') {
    const problem = checkProblem(control.arg);
    if (problem) return deny(problem);
    if (run.state.check && run.state.check !== control.arg) run.state.checkHistory.push(run.state.check);
    run.state.check = control.arg;
    run.state.nudges = 0;
    save(run);
    return null;
  }
  if (control?.verb === 'stop') {
    finish(run, 'stopped', { reason: control.arg || null });
    return null;
  }
  const reason = guard(tool, ti, cwd);
  return reason ? deny(reason) : null;
}

export function onStop(input) {
  const run = activeRun(input.session_id);
  if (!run) return null;
  const s = run.state;
  const tooMany = () => s.attempts >= MAX_ATTEMPTS;

  if (!s.check) {
    s.nudges++;
    if (s.nudges > 2) return say(`run ended: no check was recorded (${finish(run, 'no-check').outcome}).`);
    save(run);
    return block(
      `record the command that reproduces the CI failure on this machine before you finish:\n${ctl('check', '"<command>"')}\n` +
        `If you cannot go on (no access to the CI logs, a decision only the user can make), end the run and say why:\n${ctl('stop', '"<why>"')}`,
    );
  }

  const result = runCheck(s.check, s.root);
  if (!result.ok) {
    s.attempts++;
    if (tooMany()) {
      finish(run, 'gave-up', { lastOutput: result.out.slice(-1500) });
      return say(`the check still fails after ${s.attempts} attempts: \`${s.check}\`. Run ended, nothing more is asked of Claude.`);
    }
    save(run);
    const why = result.timedOut ? 'timed out' : `exited with ${result.status}`;
    return block(`the check \`${s.check}\` ${why} (attempt ${s.attempts} of ${MAX_ATTEMPTS}). Keep fixing.\n\n${result.out}`);
  }

  if (git(s.root, ['status', '--porcelain'])) {
    s.nudges++;
    if (s.nudges <= 2) {
      save(run);
      return block('the check passes. Commit the fix (only the files it needs), then finish.');
    }
  }

  const head = git(s.root, ['rev-parse', 'HEAD']);
  if (head === s.headBefore) {
    const done = finish(run, 'passes-without-change');
    return say(`\`${done.check}\` passes here and nothing was committed: the failure may be in CI only (secrets, versions, flaky test).`);
  }

  const remote = remoteCi(s.root);
  if (remote.remote === 'failure') {
    s.attempts++;
    if (tooMany()) {
      finish(run, 'gave-up', remote);
      return say(`CI still fails on the pushed commit after ${s.attempts} attempts. Run ended.`);
    }
    save(run);
    return block(`the check passes here but CI fails on the pushed commit:\n${remote.failed.join('\n')}\nRead the failed logs (gh run view --log-failed) and keep fixing.`);
  }
  const done = finish(run, remote.remote === 'success' ? 'fixed' : 'fixed-locally', remote);
  return say(`${done.outcome} (\`${done.check}\` passes; CI: ${remote.remote}). Run logged in ${logFile()}.`);
}

// ---------------------------------------------------------------------------
// Reminder at session start: the CI of this branch is red.

const REMIND_EVERY_MS = 6 * 60 * 60 * 1000;
const FAILED = ['failure', 'timed_out', 'startup_failure'];

/**
 * Failed runs of the branch's latest pushed commit, or null when there is nothing to say:
 * no run, still running, green, or already said for this commit in the last hours.
 */
export function redCi(runs, seen = {}, now = Date.now()) {
  // Runs GitHub starts itself (Dependabot, CodeQL default setup) are not the project's CI.
  const own = (runs ?? []).filter((r) => r.event !== 'dynamic');
  if (!own.length) return null;
  const sha = own[0].headSha;
  // Newest first: keep each workflow's latest run on that commit, so a re-run that passed wins.
  const latest = new Map();
  for (const r of own) if (r.headSha === sha && !latest.has(r.workflowName || r.name)) latest.set(r.workflowName || r.name, r);
  const failed = [...latest.values()].filter((r) => r.status === 'completed' && FAILED.includes(r.conclusion));
  if (!failed.length) return null;
  if (seen[sha] && now - seen[sha] < REMIND_EVERY_MS) return null;
  return { sha, failed: failed.map((r) => ({ name: r.workflowName || r.name, url: r.url })) };
}

export function onSessionStart(input) {
  if (input.source && input.source !== 'startup') return null;
  const cwd = input.cwd;
  const branch = git(cwd, ['branch', '--show-current']);
  if (!branch || !git(cwd, ['remote', 'get-url', 'origin'])) return null;
  const r = spawnSync(
    'gh',
    ['run', 'list', '--branch', branch, '--limit', '15', '--json', 'headSha,status,conclusion,name,workflowName,url,event'],
    { cwd, encoding: 'utf8', timeout: 8000 },
  );
  if (r.status !== 0) return null;
  let runs;
  try {
    runs = JSON.parse(r.stdout || '[]');
  } catch {
    return null;
  }
  const seenFile = join(home(), 'reminded.json');
  const seen = readJson(seenFile) ?? {};
  const red = redCi(runs, seen);
  if (!red) return null;
  seen[red.sha] = Date.now();
  for (const [sha, at] of Object.entries(seen)) if (Date.now() - at > 7 * 24 * 3600 * 1000) delete seen[sha];
  mkdirSync(home(), { recursive: true });
  writeFileSync(seenFile, JSON.stringify(seen));
  const list = red.failed.map((f) => `- ${f.name}: ${f.url}`).join('\n');
  const short = red.sha.slice(0, 7);
  return {
    systemMessage: `fix-ci: the CI of ${branch} is red (${red.failed.map((f) => f.name).join(', ')}, commit ${short}). Type /fix-ci to repair it.`,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext:
        `The CI of branch ${branch} failed on its latest pushed commit ${short}:\n${list}\n` +
        'In your first reply, tell the user in one line, in their language, and offer to fix it with /fix-ci. ' +
        'Do not start fixing it unless they agree. If they agree, use the fix-ci skill.',
    },
  };
}

// ---------------------------------------------------------------------------
// CLI

function report() {
  if (!existsSync(logFile())) return 'No /fix-ci run yet.';
  const runs = readFileSync(logFile(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const lines = runs.map((r) => {
    const min = Math.round((Date.parse(r.ended) - Date.parse(r.started)) / 60000);
    return `${r.started.slice(0, 16).replace('T', ' ')}  ${r.repo.padEnd(20)} ${String(r.outcome).padEnd(22)} ${String(min).padStart(4)} min  ${r.attempts} failed check(s)`;
  });
  const fixed = runs.filter((r) => r.outcome === 'fixed' || r.outcome === 'fixed-locally').length;
  return `${lines.join('\n')}\n\n${fixed} fixed out of ${runs.length} run(s).`;
}

function status(verb) {
  const gitDir = git(process.cwd(), ['rev-parse', '--absolute-git-dir']);
  const state = gitDir ? readJson(join(gitDir, 'fix-ci.json')) : null;
  if (verb === 'stop') return state ? 'The run is still open: the fix-ci hook did not see this command.' : 'Run ended and logged.';
  if (!state)
    return verb === 'status'
      ? 'No /fix-ci run in this repository.'
      : 'No run recorded: the fix-ci hooks did not run, so the guardrails are off. Check that the plugin is enabled (/plugin).';
  return [
    `Run on ${state.repo} (${state.branch ?? 'detached'}) since ${state.started}.`,
    `Check: ${state.check ? `\`${state.check}\`` : 'not recorded yet'}.`,
    `Failed checks so far: ${state.attempts} of ${MAX_ATTEMPTS}.`,
  ].join('\n');
}

async function main() {
  const verb = process.argv[2];
  if (verb === 'hook') {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw || '{}');
    const handler = { SessionStart: onSessionStart, UserPromptSubmit: onPrompt, PreToolUse: onPreToolUse, Stop: onStop }[
      input.hook_event_name
    ];
    const out = handler ? handler(input) : null;
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }
  if (verb === 'report') return console.log(report());
  if (['start', 'check', 'stop', 'status'].includes(verb)) return console.log(status(verb));
  console.log('Usage: fix-ci.mjs report | status | start | check "<command>" | stop "<why>"');
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) {
  main().catch((e) => {
    // A broken hook must never block the session.
    process.stderr.write(`fix-ci: ${e?.message ?? e}\n`);
    process.exit(0);
  });
}
