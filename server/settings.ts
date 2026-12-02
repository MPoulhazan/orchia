import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEffortLevel, isModelAlias } from './models.ts';

/** `claude --permission-mode` values offered in Orchia. */
export const PERMISSION_MODES = ['manual', 'acceptEdits', 'plan', 'auto'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.includes(value as any);
}

/** What new sessions start with (null keeps Claude Code's own default), and what Orchia does on its own. */
export interface Settings {
  model: string | null;
  effort: string | null;
  permissionMode: PermissionMode | null;
  /** Before sending the next Up next prompt, type /compact when the context is well filled. */
  compactBetweenTasks: boolean;
  /** After a connector change, restart the project's sessions once Claude is free, keeping the conversation. */
  restartAfterConnectorChange: boolean;
  /** A scheduled prompt marked "Run on its own" goes to Up next by itself when due (off: Orchia only reminds). */
  scheduledRun: boolean;
  /** Start sessions with Claude Code's Remote Control, so they can be continued from the Claude app or claude.ai/code. */
  remoteControl: boolean;
  /** Once paired, send what needs you (waiting sessions, permission requests, end summaries) to Orchia Cloud, to read only. */
  remoteNeeds: boolean;
  /** Once paired, send the security alerts (CVEs, secrets that reached the model, risky settings) to Orchia Cloud. */
  remoteSecurity: boolean;
  /** Once paired, list the running sessions (name, project, state, lot, cost) on Orchia Cloud's Devices page. */
  remoteSessions: boolean;
  /** Once sessions are listed there, let Orchia Cloud run what Up next holds back, by ID. */
  remoteRunNext: boolean;
  /** Once sessions are listed there, let Orchia Cloud start a run of lots ready on this computer, by ID. */
  remoteStartRuns: boolean;
  /** Once paired, send token use per project, day and model, the plan limits and the token diet to Orchia Cloud. */
  remoteUsage: boolean;
  /** Once token use is sent, let Orchia Cloud turn off a project's unused connectors, and undo it. */
  remoteDietActions: boolean;
  /** Once sessions are listed there, also send each turn's steps in short (counts for files, a shell command's text). */
  remoteTrail: boolean;
  /** Once paired, send the stack Claude mapped in each project (.orchia/stack.json), and let Orchia Cloud ask for a new map. */
  remoteStack: boolean;
  /** Once the stack is sent, let Orchia Cloud start a lot fixing a risk of a project (Fix with Claude), from the risk's facts. */
  remoteStackFix: boolean;
}

const DEFAULTS: Settings = {
  model: null,
  effort: null,
  permissionMode: null,
  compactBetweenTasks: true,
  restartAfterConnectorChange: true,
  scheduledRun: false,
  remoteControl: false,
  remoteNeeds: false,
  remoteSecurity: false,
  remoteSessions: false,
  remoteRunNext: false,
  remoteStartRuns: false,
  remoteUsage: false,
  remoteDietActions: false,
  remoteTrail: false,
  remoteStack: false,
  remoteStackFix: false,
};

/** Keeps known values only, so a hand-edited or older file never breaks a launch. */
function clean(raw: any): Settings {
  return {
    model: isModelAlias(raw?.model) ? raw.model : null,
    effort: isEffortLevel(raw?.effort) ? raw.effort : null,
    permissionMode: isPermissionMode(raw?.permissionMode) ? raw.permissionMode : null,
    compactBetweenTasks: raw?.compactBetweenTasks !== false,
    restartAfterConnectorChange: raw?.restartAfterConnectorChange !== false,
    scheduledRun: raw?.scheduledRun === true,
    remoteControl: raw?.remoteControl === true,
    remoteNeeds: raw?.remoteNeeds === true,
    remoteSecurity: raw?.remoteSecurity === true,
    remoteSessions: raw?.remoteSessions === true,
    remoteRunNext: raw?.remoteRunNext === true,
    remoteStartRuns: raw?.remoteStartRuns === true,
    remoteUsage: raw?.remoteUsage === true,
    remoteDietActions: raw?.remoteDietActions === true,
    remoteTrail: raw?.remoteTrail === true,
    remoteStack: raw?.remoteStack === true,
    remoteStackFix: raw?.remoteStackFix === true,
  };
}

export class SettingsStore {
  private readonly file: string;
  private settings: Settings = { ...DEFAULTS };

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'settings.json');
    if (!existsSync(this.file)) return;
    try {
      this.settings = clean(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch (err) {
      console.error(`Could not read ${this.file}:`, err);
    }
  }

  get(): Settings {
    return { ...this.settings };
  }

  /** Throws on an unknown value instead of silently dropping it. */
  update(patch: Partial<Settings>) {
    const next = { ...this.settings, ...patch };
    if (next.model !== null && !isModelAlias(next.model)) throw new Error('Unknown model');
    if (next.effort !== null && !isEffortLevel(next.effort)) throw new Error('Unknown effort level');
    if (next.permissionMode !== null && !isPermissionMode(next.permissionMode)) throw new Error('Unknown permission mode');
    if (typeof next.compactBetweenTasks !== 'boolean') throw new Error('compactBetweenTasks must be true or false');
    if (typeof next.restartAfterConnectorChange !== 'boolean') throw new Error('restartAfterConnectorChange must be true or false');
    if (typeof next.scheduledRun !== 'boolean') throw new Error('scheduledRun must be true or false');
    if (typeof next.remoteControl !== 'boolean') throw new Error('remoteControl must be true or false');
    if (typeof next.remoteNeeds !== 'boolean') throw new Error('remoteNeeds must be true or false');
    if (typeof next.remoteSecurity !== 'boolean') throw new Error('remoteSecurity must be true or false');
    if (typeof next.remoteSessions !== 'boolean') throw new Error('remoteSessions must be true or false');
    if (typeof next.remoteRunNext !== 'boolean') throw new Error('remoteRunNext must be true or false');
    if (typeof next.remoteStartRuns !== 'boolean') throw new Error('remoteStartRuns must be true or false');
    if (typeof next.remoteUsage !== 'boolean') throw new Error('remoteUsage must be true or false');
    if (typeof next.remoteDietActions !== 'boolean') throw new Error('remoteDietActions must be true or false');
    if (typeof next.remoteTrail !== 'boolean') throw new Error('remoteTrail must be true or false');
    if (typeof next.remoteStack !== 'boolean') throw new Error('remoteStack must be true or false');
    if (typeof next.remoteStackFix !== 'boolean') throw new Error('remoteStackFix must be true or false');
    this.settings = next;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.settings, null, 2));
    renameSync(tmp, this.file);
  }
}
