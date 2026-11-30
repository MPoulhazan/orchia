/**
 * The turn's activity trail for Orchia Cloud (live card lot 4): "Read 6 → Edit 3 → npm test ✗ →
 * Edit 1 → npm test ✓". Easier to take in than the chat, and built to leak little: file tools only
 * count (no path ever), searches and web calls only count, a connector shows its server's name, and
 * a shell command shows its text, which the caller masks and cuts like a permission target.
 * Consecutive calls of the same kind (or the same command with the same outcome) merge.
 */

export type TrailKind = 'read' | 'search' | 'edit' | 'run' | 'web' | 'agent' | 'use' | 'other';

export interface TrailEntry {
  kind: TrailKind;
  /** How many calls in a row. */
  count: number;
  /** The command for `run`, the connector for `use`, the tool for `other`; null otherwise. */
  label: string | null;
  /** For `run`: whether the command succeeded. */
  ok: boolean | null;
}

/** The trail keeps the turn's last steps; older ones are summed up as `dropped`. */
export const TRAIL_MAX = 12;

export interface Trail {
  entries: TrailEntry[];
  dropped: number;
}

export const emptyTrail = (): Trail => ({ entries: [], dropped: 0 });

/** What a tool call adds to the trail, or null for the tools that ask the user (they are a wait, not a step). */
export function trailStep(toolName: unknown, input: any, failed: boolean): Omit<TrailEntry, 'count'> | null {
  const tool = String(toolName ?? '');
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  switch (tool) {
    case '':
    case 'AskUserQuestion':
    case 'ExitPlanMode':
    case 'TodoWrite':
      return null;
    case 'Read':
    case 'NotebookRead':
      return { kind: 'read', label: null, ok: null };
    case 'Glob':
    case 'Grep':
    case 'LS':
      return { kind: 'search', label: null, ok: null };
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { kind: 'edit', label: null, ok: null };
    case 'Bash':
    case 'PowerShell':
      return { kind: 'run', label: text(input?.command).split('\n')[0] || null, ok: !failed };
    case 'WebFetch':
    case 'WebSearch':
      return { kind: 'web', label: null, ok: null };
    case 'Task':
    case 'Agent':
      return { kind: 'agent', label: null, ok: null };
  }
  const mcp = tool.match(/^mcp__(.+?)__/);
  if (mcp) return { kind: 'use', label: mcp[1], ok: null };
  return { kind: 'other', label: tool, ok: null };
}

/** Adds a step: merged into the last entry when it is the same kind (same command and outcome for `run`). */
export function addStep(trail: Trail, step: Omit<TrailEntry, 'count'>): Trail {
  const last = trail.entries[trail.entries.length - 1];
  if (last && last.kind === step.kind && last.label === step.label && last.ok === step.ok) {
    return { ...trail, entries: [...trail.entries.slice(0, -1), { ...last, count: last.count + 1 }] };
  }
  const entries = [...trail.entries, { ...step, count: 1 }];
  const over = Math.max(0, entries.length - TRAIL_MAX);
  return { entries: entries.slice(over), dropped: trail.dropped + entries.slice(0, over).reduce((n, e) => n + e.count, 0) };
}
