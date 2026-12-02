import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, platform } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { Triage } from './triage.ts';
import type { RemoteStack } from './stackDiscovery.ts';
import type { RemoteRegistrar } from './registrars.ts';
import type { RemoteProviderCheck } from './providerChecks.ts';

// Optional link to an Orchia Cloud account. Off until the user turns it on in Settings; pairing
// works like `gh auth login`: Orchia shows a code, the user approves it in the browser.
// The connection is outbound only: the cloud never reaches into this machine.
// Always sent: this computer's name, Orchia's version and the OS. With "Needs you on your phone"
// turned on, also what needs you (RemoteNeed below); with "Security alerts in Orchia Cloud", the
// open security issues (RemoteFinding); with "Sessions on Orchia Cloud", the running sessions and how
// each lot of a run ended (RemoteLotResult). Never prompts, code, terminal output or a secret's value.
// The cloud answers nothing: requests and questions are answered in the Claude app, through Remote Control.
// From the Security page it may ask for a fix that only restricts Claude (RemoteFix), nothing else.
// With "Stack on Orchia Cloud", the stack Claude mapped in each project (RemoteStack), and the cloud
// may ask for a new map of a project, which starts a discovery session here (stackRescan).

const CLOUD_URL = (process.env.ORCHIA_CLOUD_URL ?? 'https://app.orchia.app').replace(/\/$/, '');
/** Close code the cloud sends when this device was unpaired there. */
const CLOSE_REVOKED = 4401;
/** Another Orchia with this same pairing connected after us: retrying would kick it off in turn. */
const CLOSE_REPLACED = 4409;
const RECONNECT_MAX_MS = 60_000;

const VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

export type CloudStatus =
  | { state: 'off'; url: string; note: string | null }
  | { state: 'pairing'; url: string; userCode: string; verifyUrl: string; expiresAt: number }
  | { state: 'connecting' | 'connected'; url: string; name: string };

interface Saved {
  url: string;
  token: string;
  name: string;
}

/** One session that needs you, as the phone shows it. Settings lists these fields as what is sent. */
export interface RemoteNeed {
  sessionId: string;
  session: string;
  project: string;
  /** What waits. Nothing is answered through Orchia Cloud: with Remote Control on, `remoteUrl` opens the session in the Claude app. */
  kind: 'permission' | 'waiting' | 'done';
  detail: string | null;
  permission: { id: string; tool: string; verb: string; target: string } | null;
  /** The end-of-turn summary, for `done`. */
  summary: string | null;
  /** Remote Control is on: the session's claude.ai link, where the phone answers it in the Claude app. */
  remoteUrl: string | null;
}

/**
 * One open security issue, as Orchia Cloud's Security page shows it. Settings lists these fields
 * as what is sent. A secret is only named by its kind and first and last characters (`ghp_…a41f`).
 */
export interface RemoteFinding {
  /** Stable while the issue lasts, so the cloud can tell when it was resolved. */
  id: string;
  category: 'cve' | 'secret' | 'config';
  severity: 'low' | 'moderate' | 'high' | 'critical';
  title: string;
  detail: string;
  /** Null when it concerns every project (the user's settings, a shared connector). */
  project: string | null;
  session: string | null;
  /** Where to fix it: the advisory's review, the page to revoke a token. */
  fixUrl: string | null;
  since: number;
  /** What the user decided (server/triage.ts): the cloud files it under Accepted risk or Closed. */
  triage: Triage | null;
  /**
   * The one-click fix Orchia Cloud may ask for, only ones that restrict Claude: block reads of
   * .env files, or remove an allow rule for every shell command. Null for everything else.
   */
  fix: RemoteFix | null;
}

export type RemoteFix = 'block-env-reads' | 'remove-allow';

/** One running session, as the cloud's Devices page lists it. Settings lists these fields as what is sent. */
export interface RemoteSession {
  sessionId: string;
  session: string;
  project: string;
  state: 'working' | 'waiting' | 'idle';
  /** The lot of a plan running as a sequence. */
  lot: { n: number; total: number } | null;
  costUsd: number | null;
  /** What Up next holds back, while "Run next lot from Orchia Cloud" is on: its ID, never its text. */
  next: { id: string; held: 'stopped' | 'blocked' | 'paused' } | null;
  /** "Pause after this lot" is on: the next lot waits once the lot under way ends. */
  pauseAfterLot: boolean;
  /** The check failing again and again in this turn ("`npm test` failed 3 times"), masked and cut. */
  stuck: string | null;
  /** A run of lots ready and not started, while "Start runs from Orchia Cloud" is on: its ID and count, never its text. */
  ready: { id: string; kind: 'plan' | 'answer'; total: number } | null;
  /** Remote Control is on: the session's claude.ai link, so the phone can open it in the Claude app. Only the link, which needs the owner's sign-in. */
  remoteUrl: string | null;
  /**
   * The live card (2026-11-30): the step under way ("Run npm test", masked and cut like a permission
   * target), the counts of Claude's plan (never its text), the context filled, the lines changed and when
   * the turn started.
   */
  pulse: {
    step: string | null;
    steps: { done: number; total: number } | null;
    contextPct: number | null;
    linesAdded: number | null;
    linesRemoved: number | null;
    turnStartedAt: number | null;
    /**
     * The turn's steps in short, only with "Turn activity on Orchia Cloud" on (live card lot 4): counts
     * for files read, searched and edited (never a path), the server of a connector, and the text of a
     * shell command, masked and cut. At most the last 12 steps; `dropped` counts the ones before.
     */
    trail?: { entries: { kind: string; count: number; label: string | null; ok: boolean | null }[]; dropped: number } | null;
  };
}

/**
 * How one lot of a run ended, sent once when it ends (not a state like the others): the cloud
 * keeps these to show a run lot by lot. Settings lists these fields as what is sent. Never the
 * lot's prompt: only its number, and Claude's closing summary and reason, cut and masked.
 */
export interface RemoteLotResult {
  id: string;
  runId: string;
  sessionId: string;
  session: string;
  project: string;
  n: number;
  total: number;
  state: 'done' | 'blocked';
  /** After `LOT n BLOCKED:`; null when done, '' when the reply had no marker. */
  reason: string | null;
  checks: { kind: string; ok: boolean }[];
  files: number;
  /** Short hash of the commit the lot left, if it moved HEAD. */
  commit: string | null;
  durationMs: number | null;
  costUsd: number | null;
  summary: string | null;
  at: number;
}

/** Lot results kept while offline, sent once connected; the oldest go first past this. */
const MAX_LOT_OUTBOX = 50;

/** One project's tokens on one day with one model. Settings lists these fields as what is sent. */
export interface RemoteUsageRow {
  project: string;
  day: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  sessions: number;
  costUsd: number | null;
}

/** A token diet finding: its kind and title, never a prompt's text. */
export interface RemoteDietFinding {
  project: string;
  /** The same while the finding stays open, whatever its count: a repeated prompt's is a hash of it. */
  key: string;
  kind: string;
  title: string;
  /** About this many tokens at the start of every session, when known. */
  tokens: number | null;
  /** What Orchia Cloud may ask for, while "Optimize from Orchia Cloud" is on. */
  action: 'disable-connectors' | null;
}

/** A change asked from Orchia Cloud that can still be undone from there. */
export interface RemoteDietUndo {
  project: string;
  key: string;
  count: number;
  at: number;
}

export interface RemoteUsage {
  days: number;
  rows: RemoteUsageRow[];
  limits: { fiveHour: { usedPct: number; resetsAt: number | null } | null; sevenDay: { usedPct: number; resetsAt: number | null } | null } | null;
  findings: RemoteDietFinding[];
  undo: RemoteDietUndo[];
}

export interface CloudHooks {
  onChange: () => void;
  /** What needs you right now; null while "Needs you on your phone" is off. */
  needs: () => RemoteNeed[] | null;
  /** Open security issues; null while "Security alerts in Orchia Cloud" is off. */
  security: () => RemoteFinding[] | null;
  /** Token use, limits and diet; null while "Token use on Orchia Cloud" is off. */
  usage: () => RemoteUsage | null;
  /** Running sessions; null while "Sessions on Orchia Cloud" is off. */
  sessions: () => RemoteSession[] | null;
  /** Applies the fix of a security issue from the cloud's Security page; returns why it was refused, or null once applied. */
  fix: (findingId: string) => string | null;
  /** Runs the item Up next holds back, by ID; returns why it was refused, or null once started. */
  runNext: (sessionId: string, itemId: string) => string | null;
  /** Starts a run of lots ready on this computer, by ID; returns why it was refused, or null once started. */
  startRun: (sessionId: string, readyId: string) => string | null;
  /** Turns "Pause after this lot" on or off; returns why it was refused, or null once done. */
  pause: (sessionId: string, on: boolean) => string | null;
  /** Applies, or undoes, a token diet change asked from the Usage page; returns why it was refused, or null once done. */
  diet: (project: string, key: string, undo: boolean) => Promise<string | null>;
  /** The stack Claude mapped in each project; null while "Stack on Orchia Cloud" is off. */
  stack: () => RemoteStack[] | null;
  /** Starts Claude's stack discovery in a project, by its name; returns why it was refused, or null once started. */
  stackRescan: (project: string) => string | null;
  /** Starts a lot fixing a Stack risk from its facts (Fix with Claude); returns why it was refused, or null once started. */
  stackFix: (msg: unknown) => string | null;
  /** Does a provider action with the write token the user gave for it; returns why it was refused, or null once done. */
  providerAction: (provider: string, action: string, target: string) => Promise<string | null>;
  /** The registrars' last checks (domains, renewals, locks); null while "Stack on Orchia Cloud" is off. */
  registrars: () => RemoteRegistrar[] | null;
  /** The providers' last checks (quotas, renewals, security); null while "Stack on Orchia Cloud" is off. */
  providers: () => RemoteProviderCheck[] | null;
}

export class CloudLink {
  private readonly file: string;
  private saved: Saved | null = null;
  private status: CloudStatus = { state: 'off', url: CLOUD_URL, note: null };
  private ws: WebSocket | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private retries = 0;
  /** The needs last sent on the current connection, to send only changes. */
  private sentNeeds: string | null = null;
  private sentSecurity: string | null = null;
  private sentSessions: string | null = null;
  private sentUsage: string | null = null;
  private sentStack: string | null = null;
  private sentRegistrars: string | null = null;
  private sentProviders: string | null = null;
  /** Lot results not sent yet: an event, unlike the rest, so one that ends offline waits here. */
  private lotOutbox: RemoteLotResult[] = [];

  constructor(dir: string, private readonly hooks: CloudHooks) {
    this.file = join(dir, 'cloud.json');
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (typeof raw?.token === 'string' && raw.url === CLOUD_URL) {
        this.saved = { url: raw.url, token: raw.token, name: String(raw.name ?? hostname()) };
        // Once the server is fully set up: connecting reports its status through onChange.
        setImmediate(() => this.connect());
      }
    } catch (err) {
      console.error(`Could not read ${this.file}:`, err);
    }
  }

  get(): CloudStatus {
    return this.status;
  }

  private set(status: CloudStatus) {
    this.status = status;
    this.hooks.onChange();
  }

  /** Sends what needs you when it changed. Called on every state change; cheap when nothing moved. */
  report() {
    const ws = this.ws;
    if (!ws || this.status.state !== 'connected' || ws.readyState !== ws.OPEN) return;
    const items = this.hooks.needs() ?? [];
    const json = JSON.stringify(items);
    if (json !== this.sentNeeds) {
      this.sentNeeds = json;
      ws.send(JSON.stringify({ type: 'needs', items }));
    }
    const running = this.hooks.sessions() ?? [];
    const sessions = JSON.stringify(running);
    if (sessions !== this.sentSessions) {
      this.sentSessions = sessions;
      ws.send(JSON.stringify({ type: 'sessions', items: running }));
    }
    // null tells the cloud to forget this computer's issues: the switch was turned off.
    const findings = this.hooks.security();
    const security = JSON.stringify(findings);
    if (security !== this.sentSecurity) {
      this.sentSecurity = security;
      ws.send(JSON.stringify({ type: 'security', items: findings }));
    }
    // null here too: the cloud forgets this computer's token use.
    const usage = this.hooks.usage();
    const usageJson = JSON.stringify(usage);
    if (usageJson !== this.sentUsage) {
      this.sentUsage = usageJson;
      ws.send(JSON.stringify({ type: 'usage', usage }));
    }
    // null: the switch is off. The cloud keeps the stack it has, which describes the projects, not this computer.
    const stack = this.hooks.stack();
    const stackJson = JSON.stringify(stack);
    if (stackJson !== this.sentStack) {
      this.sentStack = stackJson;
      ws.send(JSON.stringify({ type: 'stack', items: stack }));
    }
    const registrars = this.hooks.registrars();
    const registrarsJson = JSON.stringify(registrars);
    if (registrarsJson !== this.sentRegistrars) {
      this.sentRegistrars = registrarsJson;
      ws.send(JSON.stringify({ type: 'registrars', items: registrars }));
    }
    const providers = this.hooks.providers();
    const providersJson = JSON.stringify(providers);
    if (providersJson !== this.sentProviders) {
      this.sentProviders = providersJson;
      ws.send(JSON.stringify({ type: 'provider-checks', items: providers }));
    }
  }

  /** Sends how a lot ended, now if connected, else once connected. Only while paired. */
  lotResult(result: RemoteLotResult) {
    if (!this.saved) return;
    this.lotOutbox.push(result);
    if (this.lotOutbox.length > MAX_LOT_OUTBOX) this.lotOutbox.splice(0, this.lotOutbox.length - MAX_LOT_OUTBOX);
    this.flushLots();
  }

  private flushLots() {
    const ws = this.ws;
    if (!ws || this.status.state !== 'connected' || ws.readyState !== ws.OPEN) return;
    for (const item of this.lotOutbox.splice(0)) ws.send(JSON.stringify({ type: 'lot-result', item }));
  }

  /** Asks the cloud for a code; the user approves it in the browser while Orchia polls. */
  async pair(): Promise<CloudStatus> {
    if (this.saved) {
      // Still paired, just disconnected (taken over by another copy): reconnect, no new code.
      if (this.status.state === 'off') this.connect();
      return this.status;
    }
    this.stopPolling();
    const name = hostname();
    const res = await fetch(`${CLOUD_URL}/api/device-auth/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`Orchia Cloud answered ${res.status}. Try again in a minute.`);
    const code = (await res.json()) as {
      device_code: string;
      user_code: string;
      verification_uri_complete: string;
      expires_in: number;
      interval: number;
    };
    const expiresAt = Date.now() + code.expires_in * 1000;
    this.set({ state: 'pairing', url: CLOUD_URL, userCode: code.user_code, verifyUrl: code.verification_uri_complete, expiresAt });

    const poll = async () => {
      if (Date.now() > expiresAt) return this.set({ state: 'off', url: CLOUD_URL, note: 'The code expired before it was approved. Try again.' });
      try {
        const r = await fetch(`${CLOUD_URL}/api/device-auth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ device_code: code.device_code }),
        });
        const body = r.ok ? ((await r.json()) as { status: string; token?: string }) : { status: 'pending' };
        if (this.status.state !== 'pairing') return; // cancelled meanwhile
        if (body.status === 'approved' && body.token) {
          this.pollTimer = null;
          this.save({ url: CLOUD_URL, token: body.token, name });
          this.connect();
          return;
        }
        if (body.status === 'denied') return this.set({ state: 'off', url: CLOUD_URL, note: 'Pairing was denied in the browser.' });
        if (body.status === 'expired') return this.set({ state: 'off', url: CLOUD_URL, note: 'The code expired before it was approved. Try again.' });
      } catch {
        // Offline for a moment: keep polling until the code expires.
      }
      this.pollTimer = setTimeout(poll, code.interval * 1000);
    };
    this.pollTimer = setTimeout(poll, code.interval * 1000);
    return this.status;
  }

  cancelPairing() {
    this.stopPolling();
    if (this.status.state === 'pairing') this.set({ state: 'off', url: CLOUD_URL, note: null });
  }

  /** Unpairs on the cloud too when it can be reached; forgets the token either way. */
  async disconnect() {
    const saved = this.saved;
    this.forget(null);
    if (!saved) return;
    await fetch(`${saved.url}/api/device-auth/device`, { method: 'DELETE', headers: { authorization: `Bearer ${saved.token}` } }).catch(() => {});
  }

  private connect() {
    const saved = this.saved;
    if (!saved) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.set({ state: 'connecting', url: saved.url, name: saved.name });

    const ws = new WebSocket(`${saved.url.replace(/^http/, 'ws')}/device`, { headers: { authorization: `Bearer ${saved.token}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.retries = 0;
      ws.send(JSON.stringify({ type: 'hello', version: VERSION, platform: platform() }));
    });
    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (this.ws !== ws) return;
      if (msg.type === 'ready') {
        this.sentNeeds = null;
        this.sentSecurity = null;
        this.sentSessions = null;
        this.sentUsage = null;
        this.sentStack = null;
        this.sentRegistrars = null;
        this.sentProviders = null;
        this.set({ state: 'connected', url: saved.url, name: saved.name });
        this.report();
        this.flushLots();
      }
      // Answers now go through Claude Code's Remote Control; an older Orchia Cloud still gets a clear no.
      if ((msg.type === 'answer' || msg.type === 'answer-question') && typeof msg.requestId === 'string') {
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error: 'Answer it in the Claude app: turn on Remote Control for this session in Orchia.' }));
      }
      if (msg.type === 'fix' && typeof msg.requestId === 'string') {
        const error = typeof msg.findingId === 'string' ? this.hooks.fix(msg.findingId) : 'Malformed fix';
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error }));
      }
      if (msg.type === 'diet' && typeof msg.requestId === 'string') {
        const ok = typeof msg.project === 'string' && typeof msg.key === 'string';
        const requestId = msg.requestId;
        (ok ? this.hooks.diet(msg.project, msg.key, msg.undo === true) : Promise.resolve('Malformed request'))
          .catch((err: Error) => err.message)
          .then((error) => ws.send(JSON.stringify({ type: 'answered', requestId, error })));
      }
      if (msg.type === 'start-run' && typeof msg.requestId === 'string') {
        const ok = typeof msg.sessionId === 'string' && typeof msg.readyId === 'string';
        const error = ok ? this.hooks.startRun(msg.sessionId, msg.readyId) : 'Malformed request';
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error }));
      }
      if (msg.type === 'pause' && typeof msg.requestId === 'string') {
        const ok = typeof msg.sessionId === 'string' && typeof msg.on === 'boolean';
        const error = ok ? this.hooks.pause(msg.sessionId, msg.on) : 'Malformed request';
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error }));
      }
      if (msg.type === 'stack-rescan' && typeof msg.requestId === 'string') {
        const error = typeof msg.project === 'string' ? this.hooks.stackRescan(msg.project) : 'Malformed request';
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error }));
      }
      if (msg.type === 'stack-fix' && typeof msg.requestId === 'string') {
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error: this.hooks.stackFix(msg) }));
      }
      if (msg.type === 'provider-action' && typeof msg.requestId === 'string') {
        const ok = typeof msg.provider === 'string' && typeof msg.action === 'string' && typeof msg.target === 'string';
        const requestId = msg.requestId;
        (ok ? this.hooks.providerAction(msg.provider, msg.action, msg.target) : Promise.resolve('Malformed request'))
          .catch((err: Error) => err.message)
          .then((error) => ws.send(JSON.stringify({ type: 'answered', requestId, error })));
      }
      if (msg.type === 'run-next' && typeof msg.requestId === 'string') {
        const ok = typeof msg.sessionId === 'string' && typeof msg.itemId === 'string';
        const error = ok ? this.hooks.runNext(msg.sessionId, msg.itemId) : 'Malformed request';
        ws.send(JSON.stringify({ type: 'answered', requestId: msg.requestId, error }));
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) this.forget('This computer was unpaired from Orchia Cloud.');
      ws.terminate();
    });
    ws.on('error', () => {}); // followed by 'close', which retries
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (code === CLOSE_REVOKED) return this.forget('This computer was unpaired from Orchia Cloud.');
      if (!this.saved) return;
      if (code === CLOSE_REPLACED) {
        return this.set({ state: 'off', url: saved.url, note: 'Another Orchia using this pairing took over the connection. Connect again to take it back.' });
      }
      // Back off up to a minute: the cloud may be restarting or the laptop offline.
      const delay = Math.min(RECONNECT_MAX_MS, 1000 * 2 ** this.retries++);
      this.set({ state: 'connecting', url: saved.url, name: saved.name });
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private forget(note: string | null) {
    this.stopPolling();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.saved = null;
    this.lotOutbox = [];
    rmSync(this.file, { force: true });
    this.set({ state: 'off', url: CLOUD_URL, note });
  }

  private save(saved: Saved) {
    this.saved = saved;
    const tmp = `${this.file}.tmp`;
    // The token is a credential for this account: readable by this user only.
    writeFileSync(tmp, JSON.stringify(saved, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private stopPolling() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }
}
