import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { IPty } from '@lydell/node-pty';
import { permissionAsk, type Activity, type ActivityUpdate, type PermissionAsk } from './hooks.ts';
import type { PermissionMode } from './settings.ts';
import { describeRule, type PermissionRule, type RuleView } from './permissionRules.ts';
import { DEFAULT_LOT_OPTIONS, lotNotDone, lotPrompt, splitAnswer, type LotOptions } from './planLots.ts';
import { splitDated, type DatedStep } from './schedule.ts';
import { codeBlocks, summarize, type CodeBlock, type TurnSummary } from './summary.ts';
import { TurnChecks, closingQuestion, shellFailed } from './turnCheck.ts';
import { lotResult, readHead, type LotResult, type LotStart } from './lotResult.ts';
import { copyInstructions, type SessionCopy } from './copies.ts';
import { nextPlan, usageFromStatusLine, userStatusLine, type PlanItem, type Usage } from './inspector.ts';
import { redactSecrets } from './secrets.ts';
import { remoteControlUrl } from './remoteControlUrl.ts';
import { addStep, emptyTrail, trailStep, type Trail } from './turnTrail.ts';

// These packages ship CommonJS entry points; load them through require.
const require = createRequire(import.meta.url);
const pty: typeof import('@lydell/node-pty') = require('@lydell/node-pty');
const { Terminal: HeadlessTerminal } = require('@xterm/headless') as typeof import('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize');

const SCROLLBACK = 5000;
/** A Claude Code plugin with Orchia's commands, loaded with --plugin-dir in the sessions Orchia starts. */
const PLUGIN_DIR = fileURLToPath(new URL('./plugin', import.meta.url));

/** `suspended`: restored after a server restart, resumes the conversation on demand. */
export type SessionStatus = 'running' | 'exited' | 'suspended';

export interface SessionInfo {
  id: string;
  projectId: string;
  name: string;
  cwd: string;
  status: SessionStatus;
  exitCode: number | null;
  /** When claude last exited, while the session is ended. */
  endedAt: number | null;
  createdAt: number;
  activity: Activity;
  detail: string | null;
  /** Claude finished or asked for something since the user last looked at it. */
  unseen: boolean;
  /** Model id that last answered (e.g. claude-opus-5-5), once known. */
  model: string | null;
  /** Launch choices made in Orchia; null means Claude Code's own default. */
  modelChoice: string | null;
  effortChoice: string | null;
  /** Permission mode claude was launched with; null means Claude Code's own default. */
  permissionMode: PermissionMode | null;
  liveMode: string | null;
  /** The lots of a plan waiting for review, when it splits into some ("Split into Up next"). */
  planLots: string[] | null;
  /** The lots of Claude's last answer, outside plan mode ("Run as a sequence"). */
  answerLots: string[] | null;
  /** The user asked for these lots with /lots: the lot editor opens right away. */
  answerLotsAsked: boolean;
  /** The dated steps of Claude's last answer (`### On 2026-12-01: …`), offered as "Schedule…". */
  answerDated: DatedStep[] | null;
  /** The user asked for these steps with /dated: the schedule sheet opens right away. */
  answerDatedAsked: boolean;
  /** The permission request Orchia can answer right now, oldest first. */
  permission: (PermissionAsk & { id: string; always: RuleView[] }) | null;
  /** What the last finished turn did; cleared when a new one starts. */
  summary: TurnSummary | null;
  /** "`npm test` failed 3 times": the running turn seems to go in circles. */
  stuck: string | null;
  /** Prompts sent one at a time when Claude finishes a turn. */
  queue: QueuedPrompt[];
  /**
   * Why the queue waits although Claude is idle: `typing`, there is text in Claude's
   * prompt; `stopped`, the last turn was interrupted or failed. Null otherwise.
   */
  queueHeld: 'typing' | 'stopped' | 'blocked' | 'paused' | null;
  /** "Pause after this lot" is on: the next lot waits once the lot under way ends. */
  pauseAfterLot: boolean;
  /** The user interrupted the last turn (Stop, Esc or Ctrl+C); cleared when the next one starts. */
  stoppedByUser: boolean;
  /** A lot of a split plan that ended without `LOT n DONE`: the next lots wait for the user. */
  lotBlocked: LotBlocked | null;
  /** Where a run of lots is: on lot n (or about to start it), held on lot n, or done with all of them. */
  lotRun: LotRun | null;
  /** Set when the session works in its own copy of the repository; `cwd` is then the copy. */
  copy: SessionCopy | null;
  /** Set when another session's Claude started this one through Orchia's MCP tool. */
  startedBy: StartedBy | null;
  /** Launched with Claude Code's Remote Control, so it can be continued from the Claude app. */
  remoteControl: boolean;
  /** Its claude.ai link once Remote Control is connected, read from the transcript; null otherwise. */
  remoteUrl: string | null;
}

/** The session whose Claude started this one, as it was named then. */
export interface StartedBy {
  sessionId: string;
  projectId: string;
  name: string;
}

export interface QueuedPrompt {
  id: string;
  text: string;
  /** Set on the lots of a split plan: they only go once the previous lot says it is done. */
  lot?: { n: number; total: number; clear?: boolean };
}

export interface LotBlocked {
  n: number;
  total: number;
  /** Claude's reason after `LOT n BLOCKED:`; '' when it ended without saying either way. */
  reason: string;
}

export interface LotRun {
  state: 'running' | 'blocked' | 'done';
  n: number;
  total: number;
}

export interface LaunchChoices {
  modelChoice: string | null;
  effortChoice: string | null;
  permissionMode?: PermissionMode | null;
}

/** What survives a server restart. */
export interface SessionRecord extends Partial<LaunchChoices> {
  id: string;
  permissionMode?: PermissionMode | null;
  projectId: string;
  name: string;
  cwd: string;
  createdAt: number;
  claudeSessionId: string;
  exited: boolean;
  model?: string | null;
  summary?: TurnSummary | null;
  blocks?: CodeBlock[];
  queue?: QueuedPrompt[];
  copy?: SessionCopy | null;
  usage?: Usage | null;
  plan?: PlanItem[];
  turns?: number;
  autoName?: boolean;
  approved?: Record<string, number>;
  startedBy?: StartedBy | null;
  remoteControl?: boolean;
}

/** A PermissionRequest hook kept open until someone answers it. */
interface HeldPermission extends PermissionAsk {
  id: string;
  /** Tool name and input, to recognize the call once it runs. */
  key: string;
  /** What "Always allow" saves: the rules Claude Code suggests for this request. */
  always: PermissionRule[];
  /** Answers the hook; null lets Claude Code's own prompt decide. */
  reply: (allow: boolean | null, always?: boolean) => void;
}

interface SessionOptions extends Partial<LaunchChoices> {
  projectId: string;
  cwd: string;
  name: string;
  hookSettings: string | null;
  permissionMode?: PermissionMode | null;
  cols?: number;
  rows?: number;
  /** Works in this copy instead of the project folder. */
  copy?: SessionCopy | null;
  startedBy?: StartedBy | null;
  /** Start claude with Remote Control (the setting for new sessions). */
  remoteControl?: boolean;
  /** Bring back a session from a previous server run, without starting claude yet. */
  restore?: SessionRecord;
}

/**
 * One claude process in a PTY. The PTY output is mirrored into a headless
 * terminal so a client connecting later (page reload, switching sessions)
 * receives the current screen instead of a raw replay of the byte stream.
 *
 * Events: 'data' (output chunk), 'reset' (new process), 'change' (info changed).
 */
export class Session extends EventEmitter {
  /** The context share above which to compact before the next queued prompt; null: never. Set by the server from the settings. */
  static compactAt: () => number | null = () => null;

  readonly id: string;
  readonly projectId: string;
  readonly cwd: string;
  readonly copy: SessionCopy | null;
  readonly createdAt: number;
  name: string;
  /** The name follows the conversation (first prompt, then Claude's title) until the user renames the session. */
  autoName: boolean;
  /** Claude Code's own conversation id, used to resume it with `--resume`. */
  claudeSessionId: string;
  status: SessionStatus;
  exitCode: number | null = null;
  endedAt: number | null = null;
  activity: Activity = 'starting';
  detail: string | null = null;
  unseen = false;
  model: string | null;
  modelChoice: string | null;
  effortChoice: string | null;
  /** Set at creation from the settings, or from the mode chip; Shift+Tab in the terminal changes it for the current run only. */
  permissionMode: PermissionMode | null;
  /** Launch claude with Remote Control. Set at creation from the settings, then with the session's phone button. */
  remoteControl: boolean;
  /** When claude was last launched: a Remote Control link written before belongs to an earlier launch. */
  private launchedAt = 0;
  /** The mode Claude Code reports in its hooks (after Shift+Tab too); null until the first hook of this run. */
  liveMode: string | null = null;
  /** Inspector data for the current conversation. */
  usage: Usage | null;
  plan: PlanItem[];
  turns: number;
  /** Permission requests approved in Orchia in this conversation, by tool. */
  approved: Record<string, number>;
  /** What the last finished turn did, from the Stop hook. */
  summary: TurnSummary | null;
  /** Code blocks of the last finished turn's reply, for Copy and Run. */
  blocks: CodeBlock[];
  /** Files edited or written since the turn started. */
  private turnFiles = new Set<string>();
  /** Tests, types, build… run since the turn started. */
  private turnChecks = new TurnChecks();
  /** The tool call under way or just done ("Run npm test", "Edit src/a.ts"), for Orchia Cloud's live card. */
  private lastStep: { verb: string; target: string } | null = null;
  /** When the turn under way started; null between turns. */
  private turnStartedAt: number | null = null;
  /** The turn's steps in short ("Read 6 → Edit 3 → npm test ✗"), for Orchia Cloud with its switch on. */
  private trail: Trail = emptyTrail();
  /** A step change waits for this timer: one call after another would otherwise send each one. */
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  queue: QueuedPrompt[];
  /** The last turn ended normally (Stop), so the next queued prompt may go. */
  private cleanStop = false;
  /** The user interrupted the last turn: "Stopped by you" until the next one starts. */
  private stoppedByUser = false;
  /** The lot of a split plan Claude is working on, checked for `LOT n DONE` when the turn ends. */
  private runningLot: { n: number; total: number } | null = null;
  /** The lots of Claude's last answer, offered as "Run as a sequence" until the next turn starts. */
  private answerLots: string[] | null = null;
  /** "Pause after this lot" was asked: when the lot under way ends, the next one waits. */
  private pauseRequested = false;
  /** The run waits after a lot because the user asked for a pause; any send lifts it. */
  private paused = false;
  /** Names that offer for Orchia Cloud, which may start it by this ID only; new with each answer. */
  private answerLotsId = '';
  /** The current turn answers /lots (typed, or its expanded prompt as some hooks report it). */
  private lotsAsked = false;
  /** The dated steps of Claude's last answer, offered as "Schedule…" until the next turn starts or they are scheduled. */
  answerDated: DatedStep[] | null = null;
  /** The current turn answers /dated: the schedule sheet opens right away. */
  private datedAsked = false;
  lotBlocked: LotBlocked | null = null;
  /** The last lot that said `LOT n DONE`; kept until a turn outside the run starts. */
  private lastLotDone: { n: number; total: number } | null = null;
  /** The run of lots under way, so each lot's result says which run it belongs to. */
  private runId: string | null = null;
  /** Where the lot being worked on started: its result is measured from there. */
  private lotStart: LotStart | null = null;
  /** Last keystroke from the user, and roughly how much they typed into Claude's prompt since Enter. */
  private lastInputAt = 0;
  private draftLength = 0;
  private sendTimer: NodeJS.Timeout | null = null;
  /** Orchia typed /compact before the next queued prompt, and waits for PostCompact. */
  private compacting: NodeJS.Timeout | null = null;
  /** The skill Claude last used, from the hooks. */
  lastSkill: { name: string; at: number } | null = null;
  /** The MCP server whose tool Claude last called, as in the tool name: `mcp__<server>__<tool>`. */
  lastConnector: { toolPrefix: string; at: number } | null = null;
  /** Shared with the hooks so only this session's claude can report its activity. */
  readonly token = randomBytes(24).toString('hex');
  readonly startedBy: StartedBy | null;
  /** Orchia's port, for the plugin's MCP server to call back. Set once by the server. */
  static port = 0;

  private held: HeldPermission[] = [];
  /** A plan waiting for review that splits into lots; answering it approves lot 1 only. */
  private planOffer: { id: string; lots: string[]; reply: PlanReply } | null = null;
  /** A question from Claude waiting in the terminal, held so Orchia Cloud may answer it with Claude's own options. */
  /** Orchia typed /clear before the next lot, and waits for the new conversation (SessionStart). */
  private clearing: NodeJS.Timeout | null = null;
  private readonly hookSettings: string | null;
  private cols: number;
  private rows: number;
  private proc: IPty | null = null;
  private mirror!: InstanceType<typeof HeadlessTerminal>;
  private serializer!: InstanceType<typeof SerializeAddon>;

  constructor(opts: SessionOptions) {
    super();
    const restore = opts.restore;
    this.id = restore?.id ?? randomUUID();
    this.projectId = opts.projectId;
    this.copy = restore?.copy ?? opts.copy ?? null;
    this.startedBy = restore?.startedBy ?? opts.startedBy ?? null;
    this.cwd = this.copy?.path ?? opts.cwd;
    this.name = restore?.name ?? opts.name;
    this.autoName = restore ? (restore.autoName ?? /^Session \d+$/.test(restore.name)) : true;
    this.createdAt = restore?.createdAt ?? Date.now();
    this.claudeSessionId = restore?.claudeSessionId ?? randomUUID();
    this.model = restore?.model ?? null;
    this.modelChoice = restore?.modelChoice ?? opts.modelChoice ?? null;
    this.effortChoice = restore?.effortChoice ?? opts.effortChoice ?? null;
    this.permissionMode = restore ? (restore.permissionMode ?? null) : (opts.permissionMode ?? null);
    this.remoteControl = restore ? restore.remoteControl === true : opts.remoteControl === true;
    this.usage = restore?.usage ?? null;
    this.plan = restore?.plan ?? [];
    this.turns = restore?.turns ?? 0;
    this.approved = restore?.approved ?? {};
    this.summary = restore?.summary ?? null;
    this.blocks = restore?.blocks ?? [];
    this.queue = restore?.queue ?? [];
    this.hookSettings = opts.hookSettings;
    this.cols = opts.cols ?? 120;
    this.rows = opts.rows ?? 32;
    this.resetMirror();

    if (restore) {
      this.status = restore.exited ? 'exited' : 'suspended';
    } else {
      this.status = 'running';
      this.spawn(false);
    }
  }

  private resetMirror() {
    this.mirror?.dispose();
    this.mirror = new HeadlessTerminal({ cols: this.cols, rows: this.rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.mirror.loadAddon(this.serializer);
  }

  private spawn(resume: boolean) {
    this.status = 'running';
    this.launchedAt = Date.now();
    // Remote Control writes its link a few seconds in, with no hook to say so: look again then.
    if (this.remoteControl) {
      const launch = this.launchedAt;
      for (const ms of [5_000, 15_000, 45_000]) {
        setTimeout(() => launch === this.launchedAt && this.status === 'running' && this.emit('change'), ms).unref();
      }
    }
    this.exitCode = null;
    this.endedAt = null;
    this.activity = 'starting';
    this.detail = null;
    this.unseen = false;
    this.promptShown = false;

    const [file, args] = claudeCommand(this.hookSettings, [
      ...(resume ? ['--resume', this.claudeSessionId] : ['--session-id', this.claudeSessionId]),
      // Flags apply to this session only; /model would rewrite the user's default.
      ...(this.modelChoice ? ['--model', this.modelChoice] : []),
      ...(this.effortChoice ? ['--effort', this.effortChoice] : []),
      ...(this.permissionMode ? ['--permission-mode', this.permissionMode] : []),
      ...(this.copy ? ['--append-system-prompt', copyInstructions(this.copy)] : []),
      // Orchia's own commands (/lots) and MCP server (start a session in another project), for this session only.
      '--plugin-dir',
      PLUGIN_DIR,
      // No name: an automatic session name can be the start of the first prompt. Claude Code names it after the computer.
      ...(this.remoteControl ? ['--remote-control'] : []),
    ]);
    const proc = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      env: {
        ...cleanEnv(),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        ORCHIA_SESSION_ID: this.id,
        ORCHIA_TOKEN: this.token,
        ORCHIA_PORT: String(Session.port),
        ORCHIA_USER_STATUSLINE: userStatusLine(this.cwd) ?? '',
      },
    });
    this.proc = proc;
    const mirror = this.mirror;

    // Emit only once the mirror has parsed the chunk, so a snapshot taken at any
    // moment followed by the live stream never drops or duplicates output.
    proc.onData((data) => {
      if (this.proc !== proc) return;
      mirror.write(data, () => this.emit('data', data));
    });
    proc.onExit(({ exitCode }) => {
      if (this.proc !== proc) return; // a restart already replaced this process
      this.proc = null;
      this.releasePermissions();
      this.status = 'exited';
      this.exitCode = exitCode;
      this.endedAt = Date.now();
      // Queue behind pending output so clients see the last lines before the change.
      mirror.write('', () => this.emit('change'));
    });
  }

  /** Replace the process: `resume` continues the conversation, otherwise a new one starts. */
  private relaunch(resume: boolean) {
    const old = this.proc;
    this.proc = null;
    this.releasePermissions();
    old?.kill();
    this.resetMirror();
    this.spawn(resume);
    this.emit('reset');
    this.emit('change');
  }

  /** Continue the same Claude conversation, e.g. after a server restart. */
  resume(hasTranscript: boolean) {
    if (this.status === 'running') return;
    this.restart({ fresh: false, hasTranscript });
  }

  /**
   * Kill and relaunch claude. By default the conversation carries on; `fresh`
   * starts a new one. A session that never got a prompt has no transcript to resume.
   */
  restart({ fresh, hasTranscript }: { fresh: boolean; hasTranscript: boolean }) {
    if (fresh) {
      this.claudeSessionId = randomUUID();
      this.forgetConversation();
    }
    this.relaunch(!fresh && hasTranscript);
  }

  /** Relaunch with another model / effort, keeping the conversation. */
  configure(choices: LaunchChoices, hasTranscript: boolean) {
    this.modelChoice = choices.modelChoice;
    this.effortChoice = choices.effortChoice;
    if (choices.permissionMode !== undefined) this.permissionMode = choices.permissionMode;
    this.liveMode = null; // the relaunch starts in the chosen mode
    this.model = null; // unknown until Claude reports it
    this.restart({ fresh: false, hasTranscript });
  }

  /** Turn Remote Control on or off: a running session relaunches on the same conversation, an ended one keeps it for its next start. */
  setRemoteControl(on: boolean, hasTranscript: boolean) {
    if (on === this.remoteControl) return;
    this.remoteControl = on;
    if (this.status === 'running') this.restart({ fresh: false, hasTranscript });
    else this.emit('change');
  }

  trackModel(model: string | null) {
    if (!model || model === this.model || this.status !== 'running') return;
    this.model = model;
    this.emit('change');
  }

  /** Claude switches conversations on /clear; follow it so resuming picks the current one. */
  trackClaudeSession(id: unknown) {
    if (typeof id !== 'string' || !id || id === this.claudeSessionId) return;
    this.claudeSessionId = id;
    this.forgetConversation();
    this.emit('change');
  }

  private forgetConversation() {
    this.usage = null;
    this.plan = [];
    this.turns = 0;
    this.approved = {};
    this.summary = null;
  }

  /** Cost and context, reported by the status line relay. Not broadcast: the inspector asks for them. */
  trackStatusLine(payload: unknown) {
    this.usage = usageFromStatusLine(payload);
    // The status line first reports once the prompt is on screen.
    const first = !this.promptShown;
    this.promptShown = true;
    if (this.pending) return this.flushPending();
    // A new conversation waiting for its first prompt can take one from Up next.
    if (first && !this.turns) {
      this.cleanStop = true;
      this.scheduleSend();
    }
  }

  /** Claude's prompt has been on screen since this process started. */
  private promptShown = false;

  private pending: string | null = null;

  /** Types a prompt and submits it once Claude is ready for input. */
  sendWhenReady(text: string) {
    this.pending = text;
    // In case the status line never reports (e.g. replaced by the user's own settings).
    setTimeout(() => this.flushPending(), 15_000).unref();
  }

  private flushPending() {
    const text = this.pending;
    if (!text || !this.proc) return;
    this.pending = null;
    this.typeLine(text);
  }

  /** Types a line into Claude's prompt and submits it. */
  typeLine(text: string) {
    this.proc?.write(text);
    // Sent apart, or the Enter arrives inside the pasted text and makes a new line.
    setTimeout(() => this.proc?.write('\r'), 400);
  }

  /** Turns and plan, from the hooks. */
  trackHook(payload: any) {
    const event = payload?.hook_event_name;
    const mode = payload?.permission_mode === "default" ? "manual" : payload?.permission_mode;
    if (typeof mode === "string" && mode !== this.liveMode) {
      this.liveMode = mode;
      this.emit("change");
    }
    if (event === 'UserPromptSubmit') {
      this.turnStartedAt = Date.now();
      this.lastStep = null;
      this.trail = emptyTrail();
      this.turns++;
      const name = this.autoName && this.turns === 1 ? nameFromPrompt(payload.prompt) : null;
      if (name) this.name = name;
      this.summary = null;
      this.blocks = [];
      this.turnFiles.clear();
      this.turnChecks.reset();
      this.answerLots = null;
      this.lotsAsked = /^\s*(\/(orchia:)?lots\b|Restate the plan you just proposed as lots)/.test(String(payload.prompt ?? ''));
      this.answerDated = null;
      this.datedAsked = /^\s*(\/(orchia:)?dated\b|Restate, as dated steps)/.test(String(payload.prompt ?? ''));
      // A prompt that isn't one of the run's lots ends the "all lots done" state.
      if (!this.runningLot) this.lastLotDone = null;
      // The user picks a blocked lot up on this computer: if it ends with LOT n DONE, that is its result.
      if (!this.runningLot && this.lotBlocked) this.beginLot(this.lotBlocked);
      this.cleanStop = false;
      this.draftLength = 0;
    }
    if (event === 'StopFailure') this.cleanStop = false;
    if (event === 'SessionStart' && payload.source === 'clear' && this.clearing) {
      clearTimeout(this.clearing);
      this.clearing = null;
      this.sendNext();
    }
    if (event === 'PostCompact' && payload.trigger === 'manual' && this.compacting) {
      clearTimeout(this.compacting);
      this.compacting = null;
      // The status line reports the smaller context with the next reply; until then, don't compact again.
      if (this.usage) this.usage = { ...this.usage, contextUsed: null };
      this.cleanStop = true;
      this.scheduleSend();
    }
    if (event === 'Stop') {
      // An answer in lots is offered only outside a run of lots, so a lot's report isn't taken for a new plan.
      const inRun = !!this.runningLot || !!this.lotBlocked || this.queue.some((q) => q.lot);
      this.answerLots = inRun ? null : splitAnswer(payload.last_assistant_message);
      this.answerLotsId = randomUUID();
      this.answerDated = inRun ? null : splitDated(payload.last_assistant_message);
      const endedLot = !!this.runningLot;
      this.checkLot(payload.last_assistant_message);
      // "Pause after this lot": the lot ended, so the next one waits. A blocked lot waits anyway.
      if (endedLot && this.pauseRequested) {
        this.pauseRequested = false;
        this.paused = !this.lotBlocked && !!this.queue[0]?.lot;
      }
      this.cleanStop = true;
      this.scheduleSend();
    }
    if (event === 'PostToolUse' && EDIT_TOOLS.has(payload.tool_name)) {
      const file = payload.tool_input?.file_path ?? payload.tool_input?.notebook_path;
      if (typeof file === 'string') this.turnFiles.add(file);
    }
    if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && SHELL_TOOLS.has(payload.tool_name)) {
      const ok = event === 'PostToolUse' && !shellFailed(payload.tool_response);
      if (this.turnChecks.record(payload.tool_input?.command, ok)) this.emit('change');
    }
    if (event === 'Stop') {
      const text = summarize(payload.last_assistant_message);
      const checks = this.turnChecks.list();
      const question = closingQuestion(payload.last_assistant_message);
      this.summary = text ? { text, files: this.turnFiles.size, at: Date.now(), checks, question } : null;
      this.blocks = codeBlocks(payload.last_assistant_message);
      this.turnChecks.stuck = null;
    }
    if (event === 'StopFailure') {
      const error = String(payload.error ?? 'error').replace(/_/g, ' ');
      this.summary = { text: `Stopped: ${error}`, files: this.turnFiles.size, at: Date.now(), checks: this.turnChecks.list(), failed: true };
      this.turnChecks.stuck = null;
    }
    if (event === 'PostToolUse' && payload.tool_name === 'Skill') {
      const input = payload.tool_input ?? {};
      const name = String(input.skill ?? input.command ?? input.name ?? '').replace(/^\//, '');
      if (name) this.lastSkill = { name, at: Date.now() };
    }
    const mcp = event === 'PostToolUse' && String(payload.tool_name ?? '').match(/^mcp__(.+?)__/);
    if (mcp) this.lastConnector = { toolPrefix: mcp[1], at: Date.now() };
    // The user answered Claude Code's own prompt: the call ran, or the turn moved on.
    if (event === 'PostToolUse' || event === 'PostToolUseFailure') this.releasePermissions((p) => p.key === permissionKey(payload));
    if (event === 'PostToolUse' && payload.tool_name === 'ExitPlanMode') this.releasePlan();
    if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'StopFailure') this.releasePermissions();
    const plan = nextPlan(this.plan, payload);
    if (plan) this.plan = plan;
    this.trackStep(event, payload);
  }

  /**
   * The step for the live card: a shell command as it starts (the long ones), any other tool once
   * done. Cleared at the end of the turn. Sent at most every few seconds, not on each call.
   */
  private trackStep(event: unknown, payload: any) {
    if (event === 'Stop' || event === 'StopFailure') {
      this.turnStartedAt = null;
      this.lastStep = null;
      return;
    }
    if (event !== 'PreToolUse' && event !== 'PostToolUse' && event !== 'PostToolUseFailure') return;
    if (event !== 'PreToolUse') {
      const step = trailStep(payload?.tool_name, payload?.tool_input, event === 'PostToolUseFailure');
      if (step) this.trail = addStep(this.trail, step);
    }
    const ask = permissionAsk(payload, this.cwd);
    if (!ask) return;
    this.lastStep = { verb: ask.verb, target: ask.target };
    this.stepTimer ??= setTimeout(() => {
      this.stepTimer = null;
      this.emit('change');
    }, STEP_EVERY_MS);
    this.stepTimer.unref?.();
  }

  /** What Orchia Cloud's live card shows besides the state: no prompt, no output, the step as Claude Code reports it. */
  pulse(): {
    step: { verb: string; target: string } | null;
    steps: { done: number; total: number } | null;
    contextPct: number | null;
    linesAdded: number | null;
    linesRemoved: number | null;
    turnStartedAt: number | null;
    trail: Trail | null;
  } {
    const u = this.usage;
    return {
      step: this.activity === 'working' ? this.lastStep : null,
      steps: this.plan.length ? { done: this.plan.filter((p) => p.status === 'completed').length, total: this.plan.length } : null,
      contextPct: u?.contextUsed != null && u.contextSize ? Math.min(100, Math.round((u.contextUsed / u.contextSize) * 100)) : null,
      linesAdded: u?.linesAdded ?? null,
      linesRemoved: u?.linesRemoved ?? null,
      turnStartedAt: this.activity === 'idle' ? null : this.turnStartedAt,
      // Kept once the turn ends: it is what the turn did.
      trail: this.trail.entries.length ? this.trail : null,
    };
  }

  /** Keeps a PermissionRequest hook open until the user answers it here or in the terminal. */
  holdPermission(ask: PermissionAsk, always: PermissionRule[], payload: any, reply: HeldPermission['reply']): string {
    const id = randomUUID();
    this.held.push({ ...ask, id, key: permissionKey(payload), always, reply });
    this.emit('change');
    return id;
  }

  /**
   * Allow or deny from Orchia; `always` also saves the suggested allow rules.
   * False when the request was already answered elsewhere.
   */
  answerPermission(id: string, allow: boolean, always = false): boolean {
    const held = this.held.find((p) => p.id === id);
    if (!held) return false;
    this.held = this.held.filter((p) => p !== held);
    if (allow) this.approved = { ...this.approved, [held.tool]: (this.approved[held.tool] ?? 0) + 1 };
    held.reply(allow, allow && always);
    if (!this.held.length) {
      // Denying stops the turn, and Claude Code fires no Stop hook for that.
      this.activity = allow ? 'working' : 'idle';
      this.detail = null;
      this.unseen = false;
    }
    this.emit('change');
    return true;
  }

  /** Lets the matching held requests go without a decision (all by default). */
  releasePermissions(which?: (p: HeldPermission) => boolean) {
    if (!which) this.releasePlan();
    const gone = this.held.filter(which ?? (() => true));
    if (!gone.length) return;
    this.held = this.held.filter((p) => !gone.includes(p));
    for (const p of gone) p.reply(null);
    this.emit('change');
  }

  /** Keeps the ExitPlanMode PermissionRequest open while the user may split the plan here. */
  holdPlan(lots: string[], reply: PlanReply): string {
    this.releasePlan();
    const id = randomUUID();
    this.planOffer = { id, lots, reply };
    this.emit('change');
    return id;
  }

  /** Lets Claude Code's own plan prompt decide; with an id, only if that offer is still the one shown. */
  releasePlan(id?: string) {
    const offer = this.planOffer;
    if (!offer || (id && offer.id !== id)) return;
    this.planOffer = null;
    offer.reply(null);
    this.emit('change');
  }

  /** Approves lot 1 of the plan and queues the others in Up next. False when the plan was answered elsewhere. */
  answerPlan(lots: string[], options = DEFAULT_LOT_OPTIONS): boolean {
    const offer = this.planOffer;
    if (!offer) return this.runAnswerLots(lots, options);
    this.planOffer = null;
    offer.reply(lots, options);
    // Ahead of what was already queued: the plan's lots finish this task before the next one starts.
    this.queue.unshift(...queuedLots(lots, options).slice(1));
    this.runningLot = { n: 1, total: lots.length };
    this.runId = randomUUID();
    this.beginLot(this.runningLot);
    this.lotBlocked = null;
    this.lastLotDone = null;
    this.activity = 'working';
    this.detail = null;
    this.unseen = false;
    this.emit('change');
    return true;
  }

  /**
   * "Run as a sequence" on an ordinary answer in lots: all of them go to the front of Up next,
   * lot 1 right away. False when the offer is gone (a new turn started).
   */
  private runAnswerLots(lots: string[], options: LotOptions): boolean {
    if (!this.answerLots) return false;
    this.answerLots = null;
    this.queue.unshift(...queuedLots(lots, options));
    this.runId = randomUUID();
    this.lotBlocked = null;
    this.lastLotDone = null;
    if (!this.sendNextNow()) this.emit('change');
    return true;
  }

  /**
   * Starts a run of lots written on this computer (Fix with Claude from Orchia Cloud): they go to the
   * front of Up next, and lot 1 is sent as soon as Claude's prompt is ready, each lot committed.
   */
  startLots(lots: string[], options = DEFAULT_LOT_OPTIONS) {
    this.queue.unshift(...queuedLots(lots, options));
    this.runId = randomUUID();
    this.lotBlocked = null;
    this.lastLotDone = null;
    if (!this.sendNextNow()) this.emit('change');
  }

  applyActivity({ activity, detail }: ActivityUpdate) {
    if (this.status !== 'running') return;
    // One question fires several hooks; keep the first, most specific reason.
    if (activity === 'waiting' && this.activity === 'waiting') return;
    const changed = activity !== this.activity || (detail ?? null) !== this.detail;
    this.activity = activity;
    this.detail = detail ?? null;
    if (activity === 'working') this.stoppedByUser = false;
    // Finishing a turn or blocking on the user is worth a look; working is not.
    if (activity === 'waiting' || activity === 'idle') this.unseen = this.unseen || changed;
    if (changed) this.emit('change');
  }

  markSeen() {
    if (!this.unseen) return;
    this.unseen = false;
    this.emit('change');
  }

  rename(name: string) {
    this.name = name;
    this.autoName = false;
    this.emit('change');
  }

  /** The title Claude Code gives the conversation, as `/resume` shows it. */
  trackTitle(title: string) {
    const name = title.trim().slice(0, MAX_NAME);
    if (!this.autoName || !name || name === this.name) return;
    this.name = name;
    this.emit('change');
  }

  write(data: string) {
    if (!this.proc) return;
    this.proc.write(data);
    this.trackTyping(data);
    // Enter answers the prompt on screen (the oldest request); Esc or Ctrl+C rejects them all.
    if (data.includes('\r')) this.releasePermissions((p) => p === this.held[0]);
    if (data === '\x1b' || data === '\x03') this.releasePermissions();
    // Answering a prompt in the terminal unblocks Claude before any hook says so.
    if (this.activity === 'waiting' && data.includes('\r')) this.applyActivity({ activity: 'working' });
    // Esc / Ctrl+C interrupt a turn, and Claude Code fires no Stop hook in that case.
    if (this.activity === 'working' && (data === '\x1b' || data === '\x03')) {
      this.activity = 'idle';
      this.detail = null;
      // Stopped on purpose: the queue waits for the user.
      this.cleanStop = false;
      this.stoppedByUser = true;
      this.emit('change');
    }
  }

  /** The Stop button: Esc, as if typed in the terminal. False when no turn is running. */
  stop(): boolean {
    if (this.status !== 'running' || this.activity !== 'working') return false;
    this.write('\x1b');
    return true;
  }

  // ---- Up next ------------------------------------------------------------------

  /** Notes keystrokes, so the queue never types over a draft. Focus and mouse reports don't count. */
  private trackTyping(data: string) {
    if (/^\x1b\[(I|O|<[\d;]+[mM]|M...)$/.test(data)) return;
    this.lastInputAt = Date.now();
    // Enter sends the draft; Ctrl+C and Ctrl+U clear it. (A single Esc may not, so it doesn't count.)
    if (data.includes('\r') || data === '\x03' || data === '\x15') this.draftLength = 0;
    else if (data === '\x7f' || data === '\b') this.draftLength = Math.max(0, this.draftLength - 1);
    else if (!data.startsWith('\x1b')) this.draftLength += [...data].filter((c) => c >= ' ').length;
    // A draft held the queue back and is gone now: go once the user pauses.
    if (this.draftLength === 0 && this.cleanStop && this.queue.length) this.scheduleSend(TYPING_PAUSE_MS);
  }

  enqueue(text: string) {
    this.queue.push({ id: randomUUID(), text });
    this.emit('change');
    this.scheduleSend();
  }

  dequeue(id: string) {
    this.queue = this.queue.filter((q) => q.id !== id);
    if (!this.queue.some((q) => q.lot)) this.lotBlocked = null;
    this.emit('change');
  }

  /** New order, by id; ids not given keep their place at the end. */
  reorderQueue(ids: string[]) {
    const byId = new Map(this.queue.map((q) => [q.id, q]));
    const first = ids.map((id) => byId.get(id)).filter((q): q is QueuedPrompt => !!q);
    this.queue = [...first, ...this.queue.filter((q) => !first.includes(q))];
    this.emit('change');
  }

  /**
   * Runs a command from the last reply as if typed after `!` in Claude's prompt: Claude Code
   * runs it in the session's folder and Claude sees the output. Only while Claude waits.
   */
  runCommand(command: string): string | null {
    if (!this.blocks.some((b) => b.command === command)) return 'That command is not in the last answer any more';
    if (this.status !== 'running' || !this.proc || this.activity !== 'idle' || this.held.length) return 'Claude is busy';
    if (this.draftLength > 0) return "Clear what you typed in Claude's prompt first";
    // `!` alone switches the prompt to bash mode; typed with the command, it would arrive as a paste.
    this.proc.write('!');
    setTimeout(() => this.typeLine(command), 300);
    return null;
  }

  /** "Send now": the user lifts the hold (stopped turn, or a draft they don't care about). */
  sendNextNow(): boolean {
    if (!this.canSend()) return false;
    this.sendNext();
    return true;
  }

  /** What Up next holds back on an idle session, as Orchia Cloud may ask to run it: its ID only. */
  remoteNext(): { id: string; held: 'stopped' | 'blocked' | 'paused' } | null {
    const held = this.queueHeld();
    return this.activity === 'idle' && (held === 'stopped' || held === 'blocked' || held === 'paused') ? { id: this.queue[0].id, held } : null;
  }

  /**
   * "Pause after this lot", here or from Orchia Cloud: never stops Claude, only keeps the next lot
   * waiting once the lot under way ends. Turned off while paused, the next lot goes. Returns why it refused.
   */
  setPauseAfterLot(on: boolean): string | null {
    if (on) {
      if (!this.runningLot || !this.queue.some((q) => q.lot)) return 'No lot is under way with another one after it.';
      this.pauseRequested = true;
    } else {
      this.pauseRequested = false;
      if (this.paused) {
        this.paused = false;
        if (this.sendNextNow()) return null;
      }
    }
    this.emit('change');
    return null;
  }

  /**
   * A run of lots ready on this computer and not started, as Orchia Cloud may ask to start it: a plan
   * split into lots waiting for approval, or "Run as a sequence" on Claude's last answer. ID and count only.
   */
  remoteReady(): { id: string; kind: 'plan' | 'answer'; total: number } | null {
    if (this.planOffer) return { id: this.planOffer.id, kind: 'plan', total: this.planOffer.lots.length };
    if (this.answerLots && this.activity === 'idle') return { id: this.answerLotsId, kind: 'answer', total: this.answerLots.length };
    return null;
  }

  /**
   * "Start" from Orchia Cloud: runs the lots as Orchia split them, with the default options (each lot
   * committed, no clear between), only if that offer is still the one shown. Returns why it refused.
   */
  startFromCloud(id: string): string | null {
    const gone = 'This run is no longer ready to start.';
    if (this.planOffer) return this.planOffer.id === id && this.answerPlan(this.planOffer.lots) ? null : gone;
    if (!this.answerLots || this.answerLotsId !== id) return gone;
    if (this.activity !== 'idle') return 'This session is busy.';
    if (this.draftLength > 0) return "There is a draft in Claude's prompt on this computer.";
    return this.answerPlan(this.answerLots) ? null : gone;
  }

  /** "Run next lot" from Orchia Cloud: only the item still first in line, on a free session. Returns why it refused. */
  runNextFromCloud(id: string): string | null {
    const next = this.queue[0];
    if (next?.id !== id) return 'This is no longer next in Up next.';
    if (!this.canSend() || this.activity !== 'idle') return 'This session is busy.';
    if (this.draftLength > 0) return "There is a draft in Claude's prompt on this computer.";
    if (next.lot?.clear) this.clearThenSend();
    else this.sendNext();
    return null;
  }

  private queueHeld(): SessionInfo['queueHeld'] {
    if (!this.queue.length || !this.canSend()) return null;
    if (this.lotBlocked) return 'blocked';
    if (this.paused) return 'paused';
    if (!this.cleanStop) return 'stopped';
    return this.draftLength > 0 ? 'typing' : null;
  }

  private canSend() {
    const ready = this.activity === 'idle' || (this.activity === 'starting' && this.promptShown);
    return this.status === 'running' && !!this.proc && ready && !this.held.length && this.queue.length > 0;
  }

  /** Sends the next prompt shortly after a clean Stop, once the user has not typed for a moment. */
  private scheduleSend(delay = 800) {
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      if (!this.canSend() || !this.cleanStop) return;
      if (this.lotBlocked) return this.emit('change'); // Shows why, with Resume.
      if (this.paused) return this.emit('change'); // "Pause after this lot", with Send now.
      if (this.draftLength > 0) return this.emit('change'); // Shows "waiting for your draft".
      const quiet = Date.now() - this.lastInputAt;
      if (quiet < TYPING_PAUSE_MS) return this.scheduleSend(TYPING_PAUSE_MS - quiet);
      // A lot that starts a fresh conversation doesn't need a compact first.
      if (this.queue[0]?.lot?.clear) return this.clearThenSend();
      if (this.needsCompact()) return this.compact();
      this.sendNext();
    }, delay);
    this.sendTimer.unref();
  }

  /** Claude waits with nothing pending and the user isn't typing: a restart now interrupts nothing. */
  isQuiet(): boolean {
    return (
      this.status === 'running' &&
      this.activity === 'idle' &&
      !this.held.length &&
      !this.planOffer &&
      !this.compacting &&
      !this.clearing &&
      !this.queue.length &&
      this.draftLength === 0 &&
      Date.now() - this.lastInputAt > TYPING_PAUSE_MS
    );
  }

  /**
   * A turn on a lot ended: without `LOT n DONE`, the next lots wait. A later turn that ends
   * with it (the user helped Claude finish by hand) lets them go again.
   */
  private checkLot(reply: unknown) {
    const lot = this.runningLot;
    this.runningLot = null;
    if (lot) {
      const reason = lotNotDone(reply, lot.n);
      if (reason !== null) this.lotBlocked = { ...lot, reason };
      else this.lastLotDone = lot;
      this.reportLot(reason, reply);
    } else if (this.lotBlocked && lotNotDone(reply, this.lotBlocked.n) === null) {
      this.lastLotDone = { n: this.lotBlocked.n, total: this.lotBlocked.total };
      this.lotBlocked = null;
      this.reportLot(null, reply);
    }
    this.lotStart = null;
  }

  private beginLot(lot: { n: number; total: number }) {
    this.runId ??= randomUUID();
    this.lotStart = { runId: this.runId, n: lot.n, total: lot.total, at: Date.now(), costUsd: this.usage?.costUsd ?? null, head: readHead(this.cwd) };
  }

  /** Emits `lot-result` once HEAD is read: the lot that just ended, measured from where it started. */
  private reportLot(reason: string | null, reply: unknown) {
    const start = this.lotStart;
    if (!start) return;
    const end = { reason, reply, checks: this.turnChecks.list(), files: this.turnFiles.size, at: Date.now(), costUsd: this.usage?.costUsd ?? null };
    Promise.all([start.head, readHead(this.cwd)])
      .then(([startHead, head]) => {
        const result: LotResult = lotResult(randomUUID(), start, startHead, { ...end, head });
        this.emit('lot-result', result);
      })
      .catch((err) => console.error('Could not work out a lot result:', err));
  }

  private lotRun(): LotRun | null {
    if (this.lotBlocked) return { state: 'blocked', n: this.lotBlocked.n, total: this.lotBlocked.total };
    const lot = this.runningLot ?? this.queue.find((q) => q.lot)?.lot;
    if (lot) return { state: 'running', n: lot.n, total: lot.total };
    const last = this.lastLotDone;
    return last && last.n === last.total ? { state: 'done', ...last } : null;
  }

  /** Between two queued tasks, a well-filled context is compacted now rather than by Claude Code mid-task. */
  private needsCompact(): boolean {
    const at = Session.compactAt();
    const used = this.usage?.contextUsed;
    const size = this.usage?.contextSize;
    return at !== null && !this.compacting && used != null && !!size && used / size >= at;
  }

  private compact() {
    this.cleanStop = false;
    this.typeLine('/compact');
    this.applyActivity({ activity: 'working', detail: 'Compacting before the next prompt' });
    // No PostCompact (it failed, or was cancelled): stop holding, the queue shows "Paused".
    this.compacting = setTimeout(() => {
      this.compacting = null;
      if (this.activity === 'working') this.applyActivity({ activity: 'idle' });
    }, COMPACT_TIMEOUT_MS);
    this.compacting.unref();
  }

  /** Types /clear, then the lot once Claude Code says the new conversation started (or after a short wait). */
  private clearThenSend() {
    this.cleanStop = false;
    this.typeLine('/clear');
    this.applyActivity({ activity: 'working', detail: 'Clearing before the next lot' });
    this.clearing = setTimeout(() => {
      this.clearing = null;
      this.sendNext();
    }, CLEAR_WAIT_MS);
    this.clearing.unref();
  }

  private sendNext() {
    const next = this.queue.shift();
    if (!next) return;
    this.runningLot = next.lot ?? null;
    this.paused = false;
    if (next.lot) this.beginLot(next.lot);
    else this.lotStart = null;
    this.lotBlocked = null;
    this.cleanStop = false;
    this.draftLength = 0;
    this.typeLine(next.text);
    // UserPromptSubmit confirms it; meanwhile nothing else may go.
    this.applyActivity({ activity: 'working' });
    this.emit('change');
  }

  resize(cols: number, rows: number) {
    if (cols < 2 || rows < 2 || (cols === this.cols && rows === this.rows)) return;
    this.cols = cols;
    this.rows = rows;
    this.mirror.resize(cols, rows);
    this.proc?.resize(cols, rows);
  }

  /** Current screen + scrollback as escape sequences, with the size they were laid out at. */
  snapshot(): { cols: number; rows: number; data: string } {
    return { cols: this.cols, rows: this.rows, data: this.serializer.serialize({ scrollback: SCROLLBACK }) };
  }

  dispose() {
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.releasePermissions();
    const proc = this.proc;
    this.proc = null;
    proc?.kill();
    this.mirror.dispose();
    this.removeAllListeners();
  }

  info(): SessionInfo {
    return {
      id: this.id,
      projectId: this.projectId,
      name: this.name,
      cwd: this.cwd,
      status: this.status,
      exitCode: this.exitCode,
      endedAt: this.endedAt,
      createdAt: this.createdAt,
      activity: this.activity,
      detail: this.detail,
      unseen: this.unseen,
      model: this.model,
      modelChoice: this.modelChoice,
      effortChoice: this.effortChoice,
      permissionMode: this.permissionMode,
      liveMode: this.liveMode,
      planLots: this.planOffer?.lots ?? null,
      answerLots: this.answerLots,
      answerLotsAsked: !!this.answerLots && this.lotsAsked,
      answerDated: this.answerDated,
      answerDatedAsked: !!this.answerDated && this.datedAsked,
      permission: this.held[0]
        ? {
            id: this.held[0].id,
            tool: this.held[0].tool,
            verb: this.held[0].verb,
            target: this.held[0].target,
            always: this.held[0].always.map(describeRule),
          }
        : null,
      summary: this.summary,
      stuck: this.activity === 'working' ? this.turnChecks.stuck : null,
      queue: this.queue,
      queueHeld: this.queueHeld(),
      pauseAfterLot: this.pauseRequested,
      stoppedByUser: this.stoppedByUser,
      lotBlocked: this.lotBlocked,
      lotRun: this.lotRun(),
      copy: this.copy,
      startedBy: this.startedBy,
      remoteControl: this.remoteControl,
      remoteUrl: this.remoteControl && this.status === 'running' ? remoteControlUrl(this.claudeSessionId, this.launchedAt) : null,
    };
  }

  record(): SessionRecord {
    return {
      id: this.id,
      projectId: this.projectId,
      name: this.name,
      cwd: this.cwd,
      createdAt: this.createdAt,
      claudeSessionId: this.claudeSessionId,
      exited: this.status === 'exited',
      model: this.model,
      modelChoice: this.modelChoice,
      effortChoice: this.effortChoice,
      permissionMode: this.permissionMode,
      usage: this.usage,
      plan: this.plan,
      turns: this.turns,
      approved: this.approved,
      summary: this.summary,
      blocks: this.blocks,
      queue: this.queue,
      copy: this.copy,
      autoName: this.autoName,
      startedBy: this.startedBy,
      remoteControl: this.remoteControl,
    };
  }
}

/** How often a new step may reach the cloud. */
const STEP_EVERY_MS = 3_000;

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** The queue waits this long after the user's last keystroke. */
const TYPING_PAUSE_MS = 3000;
const COMPACT_TIMEOUT_MS = 3 * 60 * 1000;
/** /clear is quick and local: without SessionStart by then, the lot goes anyway. */
const CLEAR_WAIT_MS = 4000;

/** Answers a plan held for "Split into Up next": the lots chosen, or null to let Claude Code's prompt decide. */
type PlanReply = (lots: string[] | null, options?: LotOptions) => void;
/** Claude Code's `answers` (question text → label), or null to let its own prompt decide. */

/** The lots of a run as Up next prompts; a lot after the first starts a fresh conversation in clear mode. */
function queuedLots(lots: string[], options: LotOptions): QueuedPrompt[] {
  const total = lots.length;
  return lots.map((lot, i) => ({
    id: randomUUID(),
    text: lotPrompt(lot, i + 1, lots, options),
    lot: { n: i + 1, total, ...(options.clear && i > 0 ? { clear: true } : {}) },
  }));
}

function permissionKey(payload: any): string {
  return JSON.stringify([payload?.tool_name, payload?.tool_input]);
}

// Markers set when the server itself is started from a Claude Code session or a
// VSCode terminal. Passing them down makes claude think it is a nested child
// session (e.g. transcripts disabled) or attached to an IDE it is not in.
const INHERITED_MARKERS = [
  /^CLAUDECODE$/,
  /^CLAUDE_CODE_(CHILD_SESSION|ENTRYPOINT|EXECPATH|MESSAGING_SOCKET|MESSAGING_TOKEN|SESSION_ATTENDED|SESSION_ID|SSE_PORT)$/,
  /^CLAUDE_(EFFORT|PID)$/,
  /^AI_AGENT$/,
  /^TERM_PROGRAM(_VERSION)?$/,
  /^VSCODE_/,
  /^GIT_ASKPASS$/,
];

export const MAX_NAME = 60;

/** A first name for the session until Claude titles it: the prompt's first words, cut at a word. */
export function nameFromPrompt(prompt: unknown): string | null {
  if (typeof prompt !== 'string') return null;
  // Masked before the cut below: a secret cut in two would no longer be recognized.
  let text = redactSecrets(prompt.trim().split('\n')[0].replace(/\s+/g, ' '));
  // A GitHub issue from Up next: "#12 Its title".
  const issue = text.match(/^Work on GitHub issue (#\d+) "(.*?)":/);
  if (issue) text = `${issue[1]} ${issue[2]}`;
  // Slash commands and pasted images say nothing about the task.
  if (!text || text.startsWith('/') || /^\[Image #\d+\]$/.test(text)) return null;
  const limit = 40;
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

export function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !INHERITED_MARKERS.some((re) => re.test(key))) env[key] = value;
  }
  return env;
}

function claudeCommand(hookSettings: string | null, extraArgs: string[]): [string, string[] | string] {
  const command = process.env.ORCHIA_CLAUDE ?? 'claude';
  const args = [...(hookSettings ? ['--settings', hookSettings] : []), ...extraArgs];
  if (process.platform === 'win32') {
    // `claude` is often an npm .cmd shim, which only cmd.exe can run. The command
    // line is passed pre-escaped: with /s, cmd strips the outer quotes and keeps
    // the inner ones. Our arguments are paths and UUIDs, which never contain quotes.
    const line = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    return [process.env.ComSpec ?? 'cmd.exe', `/d /s /c "${command} ${line}"`];
  }
  // ORCHIA_CLAUDE may hold arguments too (`node fake.js`): let the shell split it, as cmd does above.
  if (process.env.ORCHIA_CLAUDE) return ['/bin/sh', ['-c', `exec ${command} "$@"`, 'claude', ...args]];
  return [command, args];
}
