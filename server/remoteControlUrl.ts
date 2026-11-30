import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The claude.ai link Claude Code's Remote Control gives a session. Claude Code has no documented way
 * to hand it out, but it writes it in the transcript, as a system line of subtype `bridge_status`
 * with a `url` field, each time Remote Control connects. Read here from the transcript's new bytes
 * only, so asking again on every change costs a stat. Not documented: if the line changes shape, the
 * link is simply missing and the session still works.
 */

const CLAUDE_PROJECTS = join(homedir(), '.claude', 'projects');
const URL_SHAPE = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]{8,64}$/;
/** The transcript's clock and ours can differ a little; the line is written after the launch anyway. */
const SLACK_MS = 5_000;

interface Seen {
  file: string;
  offset: number;
  url: string | null;
  at: number;
}

const seen = new Map<string, Seen>();

function transcriptOf(claudeSessionId: string): string | null {
  try {
    for (const dir of readdirSync(CLAUDE_PROJECTS)) {
      const file = join(CLAUDE_PROJECTS, dir, `${claudeSessionId}.jsonl`);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // not in this project folder
      }
    }
  } catch {
    // no ~/.claude/projects yet
  }
  return null;
}

/** The last Remote Control link of a line batch, with when it was written. */
export function lastRemoteUrl(text: string): { url: string; at: number } | null {
  let found: { url: string; at: number } | null = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"bridge_status"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.subtype !== 'bridge_status' || typeof entry.url !== 'string' || !URL_SHAPE.test(entry.url)) continue;
      const at = Date.parse(entry.timestamp);
      found = { url: entry.url, at: Number.isNaN(at) ? 0 : at };
    } catch {
      // a line cut mid-write, or not JSON
    }
  }
  return found;
}

/** The session's Remote Control link written since `since` (its launch), or null. */
export function remoteControlUrl(claudeSessionId: string, since: number): string | null {
  let state = seen.get(claudeSessionId);
  if (!state) {
    const file = transcriptOf(claudeSessionId);
    if (!file) return null;
    state = { file, offset: 0, url: null, at: 0 };
    seen.set(claudeSessionId, state);
  }
  let size: number;
  try {
    size = statSync(state.file).size;
  } catch {
    seen.delete(claudeSessionId);
    return null;
  }
  if (size < state.offset) Object.assign(state, { offset: 0, url: null, at: 0 });
  if (size > state.offset) {
    const fd = openSync(state.file, 'r');
    try {
      const buf = Buffer.alloc(size - state.offset);
      const read = readSync(fd, buf, 0, buf.length, state.offset);
      // Only whole lines: a line still being written is read again next time.
      const end = buf.lastIndexOf(0x0a, read - 1);
      if (end >= 0) {
        const found = lastRemoteUrl(buf.subarray(0, end).toString('utf8'));
        if (found) Object.assign(state, found);
        state.offset += end + 1;
      }
    } finally {
      closeSync(fd);
    }
  }
  return state.url && state.at >= since - SLACK_MS ? state.url : null;
}
