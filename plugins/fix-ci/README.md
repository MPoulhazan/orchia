# fix-ci

A Claude Code plugin that makes a failing CI pass again, without the shortcuts.

```
/plugin install fix-ci --marketplace MPoulhazan/orchia
```

Then, in a repository whose CI is red: `/fix-ci` (optionally with the run link or the job name).

## What it does

0. **Reminder** (hook at session start): when the latest pushed commit of the branch has a failed CI run, you see it, and Claude offers to fix it in its first reply. It does not start on its own. Said at most once every 6 hours per commit; runs GitHub starts itself (Dependabot, CodeQL) are ignored. Needs `gh`.
1. **Method** (skill): read the failed logs (`gh run view --log-failed`), reproduce the failure on your machine, fix the cause, have the diff reviewed, commit, push if your instructions allow it, watch the new run.
2. **Guardrails** (hooks), only during a `/fix-ci` run and only in that session:
   - refused: skipping, isolating, deleting or emptying a test; `continue-on-error`, `allow_failure` or `|| true` added to a CI file; force push; `--no-verify`.
   - Claude records the command that reproduces the failure (`npm test`, `pytest …`). It must be able to fail: `true` or `|| true` are refused.
   - When Claude tries to finish, the hook **runs that check itself**. It fails: Claude keeps working, up to 3 attempts. It passes but nothing is committed: Claude is asked to commit. The commit is pushed: the hook reads its CI result with `gh`.
3. **Reviewer** (agent `ci-fix-reviewer`, Sonnet, read only): looks for fixes that make CI green without fixing anything (weakened assertions, swallowed errors, loosened thresholds).
4. **Log**: every run is a line in `~/.claude/fix-ci/runs.jsonl` (repository, check, outcome, attempts, commits before and after). See them all:

```
node ~/.claude/plugins/cache/orchia/fix-ci/*/scripts/fix-ci.mjs report
```

Outcomes: `fixed` (CI green on the pushed commit), `fixed-locally` (check passes, not pushed or CI unknown), `passes-without-change` (nothing to fix here: the failure is in CI only), `stopped` (Claude stopped and said why), `gave-up` (3 failed attempts), `no-check`, `abandoned`.

Outside a run the hooks do nothing but check that no run is open.
