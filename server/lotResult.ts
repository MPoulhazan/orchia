/**
 * The result of one lot of a run, worked out when its turn ends: did it say `LOT n DONE` or
 * `LOT n BLOCKED`, which checks passed, how many files it touched, the commit it left, how long
 * it took and what it cost. Orchia Cloud keeps these to show a run lot by lot (issue #2 of
 * orchia-cloud, remote lot runs). No model call, nothing read but git's HEAD.
 */

import { execFile } from 'node:child_process';
import { summarize } from './summary.ts';
import type { TurnCheck } from './turnCheck.ts';

export interface LotResult {
  /** Unique per result: the cloud ignores one it already has. */
  id: string;
  /** The same for every lot of one run, so the cloud can group them. */
  runId: string;
  n: number;
  total: number;
  state: 'done' | 'blocked';
  /** Claude's reason after `LOT n BLOCKED:`; null when done, '' when it ended without a marker. */
  reason: string | null;
  checks: TurnCheck[];
  files: number;
  /** HEAD's short hash when the lot moved it; null when it committed nothing or this is not a git repository. */
  commit: string | null;
  durationMs: number | null;
  costUsd: number | null;
  summary: string | null;
  at: number;
}

/** Where a lot started from: when, the session's cost so far, and HEAD (still being read). */
export interface LotStart {
  runId: string;
  n: number;
  total: number;
  at: number;
  costUsd: number | null;
  head: Promise<string | null>;
}

export interface LotEnd {
  reason: string | null;
  reply: unknown;
  checks: TurnCheck[];
  files: number;
  at: number;
  costUsd: number | null;
  head: string | null;
}

/** HEAD's full hash in `cwd`, or null outside a git repository. Never throws. */
export function readHead(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', 'HEAD'], { cwd, timeout: 5000, windowsHide: true }, (err, stdout) => {
      const hash = String(stdout ?? '').trim();
      resolve(!err && /^[0-9a-f]{40,64}$/.test(hash) ? hash : null);
    });
  });
}

export function lotResult(id: string, start: LotStart, startHead: string | null, end: LotEnd): LotResult {
  const cost = start.costUsd != null && end.costUsd != null && end.costUsd >= start.costUsd ? end.costUsd - start.costUsd : null;
  return {
    id,
    runId: start.runId,
    n: start.n,
    total: start.total,
    state: end.reason === null ? 'done' : 'blocked',
    reason: end.reason,
    checks: end.checks,
    files: end.files,
    commit: end.head && end.head !== startHead ? end.head.slice(0, 7) : null,
    durationMs: Math.max(0, end.at - start.at),
    costUsd: cost == null ? null : Math.round(cost * 100) / 100,
    summary: summarize(stripMarker(end.reply, start.n)),
    at: end.at,
  };
}

/** The reply without its closing `LOT n DONE` / `LOT n BLOCKED: …` line, which the state already says. */
function stripMarker(reply: unknown, n: number): unknown {
  if (typeof reply !== 'string') return reply;
  return reply.replace(new RegExp(`\\s*\\**LOT ${n} (DONE|BLOCKED\\b.*)\\**\\s*$`, 'i'), '');
}
