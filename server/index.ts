import { fixLot, parseStackFix } from './stackFix.ts';
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { Session } from './session.ts';
import { CONFIG_DIR, ProjectStore, isCopyMode } from './projects.ts';
import { iconCandidates, iconCandidatesNow, onIconsChange, projectIcon } from './projectIcon.ts';
import { cloneRepo, cloneTarget } from './clone.ts';
import { MergeConflictError, canCopy, copyChanges, copyIsEmpty, createCopy, mergeCopy, removeCopy, resolvePrompt, type SessionCopy } from './copies.ts';
import { PERMISSION_WAIT_S, activityFromHook, permissionAsk, permissionDecision, writeHookSettings } from './hooks.ts';
import { projectAllowRules, removeAllowRule, suggestedRules } from './permissionRules.ts';
import { SessionStore, hasTranscript } from './sessionStore.ts';
import { SettingsStore, isPermissionMode } from './settings.ts';
import { CloudLink, type RemoteDietFinding, type RemoteFinding, type RemoteFix, type RemoteNeed, type RemoteSession, type RemoteUsage, type RemoteUsageRow } from './cloud.ts';
import type { LotResult } from './lotResult.ts';
import { AnswerCounts, type AnswerSource } from './answerCounts.ts';
import { isEffortLevel, isModelAlias, watchModel, watchTitle } from './models.ts';
import { firstLotPlan, splitPlan } from './planLots.ts';
import { connectorNote, refreshAdvisories, skillNote } from './advisories.ts';
import { SecretStore, exposureText, redactSecrets, secretsInHook } from './secrets.ts';
import { blockedReason, secretsInGitCommand } from './commitGuard.ts';
import { configRisks, denyEnvReads, envReadsBlocked, printedEnvFile, type ConfigRisk } from './configRisks.ts';
import { RepoScanner, ignoreEnvFiles } from './repoScan.ts';
import { enableGitHubSecretScanning } from './githubSecurity.ts';
import { TriageStore, configKey, cveKey, secretKey } from './triage.ts';
import { LaterStore } from './later.ts';
import { ScheduleStore, parseScheduled } from './schedule.ts';
import { PullRequestWatcher, promptFor } from './pullRequests.ts';
import { IssueLabelWatcher } from './issueLabels.ts';
import type { LaunchChoices, SessionInfo, StartedBy } from './session.ts';
import { findProject } from './handoff.ts';
import { claudeProjectSuggestions, homeFolder, listFolder } from './folders.ts';
import { gitSummary, limitsFromStatusLine, type RateLimits } from './inspector.ts';
import { projectDiet } from './tokenDiet.ts';
import { projectUsage, USAGE_DAYS } from './usage.ts';
import { DietActionStore } from './dietActions.ts';
import { evidenceSources, PrEvidencePublisher } from './prEvidence.ts';
import { MAX_PASTE_BYTES, isPasteType, savePaste, startPasteCleanup } from './pastes.ts';
import { importSkills, previewRepo } from './githubSkills.ts';
import { dropIssue, openIssues } from './githubIssues.ts';
import {
  addConnector,
  cachedConnectors,
  onConnectorsChecked,
  projectConnectors,
  type Connector,
  removeConnector,
  serverConfig,
  setConnectorEnabled,
  setConnectorsEnabled,
  setConnectorToken,
  signIn,
  signInsFor,
} from './mcp.ts';
import { catalogAlreadyThere, catalogConnectors } from './mcpCatalog.ts';
import { checkToken, cliToken, probeConnector, tokenHelp } from './mcpProbe.ts';
import { configFrom, type McpServerConfig } from './mcpSource.ts';
import { catalogSkills, suggestionsWithStars, suggestSkills } from './skillCatalog.ts';
import { copySkill,installPlugin, newSkillPrompt, pluginCatalog, projectSkills, setEnabled, skillsElsewhere } from './skills.ts';
import { StackInventories, discoveryPrompt, type RemoteStack } from './stackDiscovery.ts';
import { RegistrarStore, type RemoteRegistrar } from './registrars.ts';
import { ProviderStore, type RemoteProviderCheck } from './providerChecks.ts';

const HOST = '127.0.0.1';
const PORT = Number(process.env.ORCHIA_PORT ?? 4317);
const DEV_WEB_PORT = 5173;
/** Share of the context window above which Orchia compacts before the next Up next prompt. */
const COMPACT_AT = 0.6;
const STATIC_DIR = fileURLToPath(new URL('../dist', import.meta.url));

const projects = new ProjectStore();
const hookSettings = writeHookSettings(CONFIG_DIR, PORT);
const sessions = new Map<string, Session>();
const sessionStore = new SessionStore(CONFIG_DIR);
const settings = new SettingsStore(CONFIG_DIR);
const secrets = new SecretStore();
const triage = new TriageStore();
const later = new LaterStore();
/** Prompts kept for a date (Scheduled): due ones show in Needs you. */
const schedule = new ScheduleStore();
const answerCounts = new AnswerCounts();
/** Pull request cards put off with ✕ or handed to Claude: back with the next commit's result. */
const pullRequestsLater = new LaterStore(join(CONFIG_DIR, 'pull-requests-later.json'));
Session.port = PORT;
Session.compactAt = () =>(settings.get().compactBetweenTasks ? COMPACT_AT : null);
startPasteCleanup();
const cloud = new CloudLink(CONFIG_DIR, { onChange: () => broadcast(), needs: remoteNeeds, security: remoteSecurity, sessions: remoteSessions, usage: remoteUsage, diet: remoteDiet, fix: remoteFix, runNext: remoteRunNext, startRun: remoteStartRun, pause: remotePause, stack: remoteStack, stackRescan: remoteStackRescan, registrars: remoteRegistrars, providers: remoteProviders, stackFix: remoteStackFix, providerAction: remoteProviderAction });

// ---- Needs you on your phone (Orchia Cloud) ---------------------------------

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** A session's name as it leaves this computer: it can be the start of the first prompt, so it may hold a secret. */
const remoteName = (name: string) => clip(redactSecrets(name), 80);

/** Running sessions that need you, cut to what Settings says is sent. */
function remoteNeeds(): RemoteNeed[] | null {
  if (!settings.get().remoteNeeds) return null;
  const projectNames = new Map(projects.list().map((p) => [p.id, p.name]));
  return [...sessions.values()].flatMap((s): RemoteNeed[] => {
    const info = s.info();
    if (info.status !== 'running') return [];
    const ask = info.permission;
    const kind = ask ? 'permission' : info.activity === 'waiting' ? 'waiting' : info.activity === 'idle' && info.summary && info.unseen ? 'done' : null;
    // A lot that ended well with more to come is not worth a phone alert: only the end of the plan, or a held lot.
    if (!kind || (kind === 'done' && info.lotRun?.state === 'running')) return [];
    const detail = (kind === 'done' && lotRunText(info)) || info.detail;
    return [
      {
        sessionId: info.id,
        session: remoteName(info.name),
        project: clip(projectNames.get(info.projectId) ?? '', 80),
        kind,
        detail: detail ? clip(detail, 200) : null,
        // A command can hold a token (`curl -H "Authorization: Bearer ghp_…"`): only its masked form leaves.
        permission: ask ? { id: ask.id, tool: clip(ask.tool, 80), verb: ask.verb, target: clip(redactSecrets(ask.target), 300) } : null,
        summary: kind === 'done' ? clip(info.summary!.text, 600) : null,
        remoteUrl: info.remoteUrl,
      },
    ];
  });
}

/** Token use for Orchia Cloud's Usage page, worked out every few minutes: reading transcripts is too slow for every report. */
let usageReport: Omit<RemoteUsage, 'limits'> | null = null;
let usageRefreshing = false;
/** A refresh asked while one runs: it runs again right after, so a change from the cloud shows at once. */
let usageAgain = false;
const dietActions = new DietActionStore(CONFIG_DIR);
const USAGE_REFRESH_MS = 10 * 60 * 1000;

function remoteUsage(): RemoteUsage | null {
  if (!settings.get().remoteUsage || !usageReport) return null;
  return { ...usageReport, limits };
}

async function refreshUsage() {
  if (!settings.get().remoteUsage) {
    usageReport = null;
    return cloud.report();
  }
  if (usageRefreshing) {
    usageAgain = true;
    return;
  }
  usageRefreshing = true;
  const canAct = settings.get().remoteDietActions;
  try {
    const rows: RemoteUsageRow[] = [];
    const findings: RemoteDietFinding[] = [];
    for (const p of projects.list()) {
      const project = clip(p.name, 80);
      for (const r of await projectUsage(p.path).catch(() => [])) rows.push({ project, ...r });
      const { connectors } = await projectConnectors(p.path).catch(() => ({ connectors: [] as Connector[] }));
      const diet = await projectDiet(p.path, connectors.filter((c) => c.state === 'connected').map((c) => ({ name: c.name, label: c.label, prefix: c.toolPrefix }))).catch(() => null);
      // A repeated prompt's id and detail hold its text: only a hash of the id leaves.
      for (const f of diet?.findings ?? []) {
        const kind = f.id.split(':')[0];
        const key = kind === 'repeat' ? `repeat:${createHash('sha256').update(f.id).digest('hex').slice(0, 12)}` : f.id;
        const action = canAct && f.id === 'unused-connectors' && f.connectors?.length ? 'disable-connectors' : null;
        findings.push({ project, key, kind, title: clip(f.title, 120), tokens: f.tokens ?? null, action });
      }
    }
    dietActions.keepProjects(new Set(projects.list().map((p) => p.id)));
    const undo = canAct
      ? dietActions.list().flatMap((a) => {
          const p = projects.get(a.projectId);
          return p ? [{ project: clip(p.name, 80), key: a.key, count: a.names.length, at: a.at }] : [];
        })
      : [];
    usageReport = { days: USAGE_DAYS, rows, findings, undo };
  } finally {
    usageRefreshing = false;
  }
  cloud.report();
  if (usageAgain) {
    usageAgain = false;
    await refreshUsage();
  }
}

/**
 * A token diet change from the Usage page. Only the project's name and the finding's key arrive:
 * the finding is worked out again here, as it is now, and only connectors can be turned off.
 */
async function remoteDiet(projectName: string, key: string, undo: boolean): Promise<string | null> {
  if (!settings.get().remoteUsage || !settings.get().remoteDietActions) return 'Optimize from Orchia Cloud is turned off in Orchia on this computer.';
  if (key !== 'unused-connectors') return 'This one is changed in Orchia on this computer.';
  const matches = projects.list().filter((p) => clip(p.name, 80) === projectName);
  if (matches.length !== 1) return matches.length ? 'Several projects have this name here: change it in Orchia on this computer.' : 'This project is no longer in Orchia.';
  const project = matches[0];
  if (undo) {
    const done = dietActions.get(project.id, key);
    if (!done) return 'Nothing to undo.';
    setConnectorsEnabled(project.path, done.names, true);
    dietActions.remove(project.id, key);
  } else {
    const { connectors } = await projectConnectors(project.path);
    const diet = await projectDiet(project.path, connectors.filter((c) => c.state === 'connected').map((c) => ({ name: c.name, label: c.label, prefix: c.toolPrefix })));
    const names = diet.findings.find((f) => f.id === key)?.connectors?.map((c) => c.name) ?? [];
    if (!names.length) return 'Already done: no unused connector is left in this project.';
    setConnectorsEnabled(project.path, names, false);
    dietActions.add({ projectId: project.id, key, names, at: Date.now() });
  }
  connectorsChangedIn(project.id);
  broadcast();
  refreshUsage().catch((err) => console.error('Could not add up token use:', err));
  return null;
}

/** Running sessions for Orchia Cloud's Devices page, cut to what Settings says is sent. */
function remoteSessions(): RemoteSession[] | null {
  if (!settings.get().remoteSessions) return null;
  return [...sessions.values()].flatMap((s): RemoteSession[] => {
    const info = s.info();
    if (info.status !== 'running') return [];
    const cost = s.usage?.costUsd;
    return [
      {
        sessionId: info.id,
        session: remoteName(info.name),
        project: clip(projects.get(info.projectId)?.name ?? '', 80),
        state: info.permission || info.activity === 'waiting' ? 'waiting' : info.activity === 'idle' ? 'idle' : 'working',
        lot: info.lotRun?.state === 'running' ? { n: info.lotRun.n, total: info.lotRun.total } : null,
        // In cents, so a tiny change of cost is not worth a message.
        costUsd: cost == null ? null : Math.round(cost * 100) / 100,
        next: settings.get().remoteRunNext ? s.remoteNext() : null,
        // The command can hold a token: only its masked form leaves.
        stuck: info.stuck ? clip(redactSecrets(info.stuck), 160) : null,
        ready: settings.get().remoteStartRuns ? s.remoteReady() : null,
        pauseAfterLot: info.pauseAfterLot,
        remoteUrl: info.remoteUrl,
        pulse: remotePulse(s),
      },
    ];
  });
}

/** The live card's fields; the step's target is masked and cut, as a permission request's is. */
function remotePulse(s: Session): RemoteSession['pulse'] {
  const { step, trail, ...rest } = s.pulse();
  const shared = settings.get().remoteTrail && trail
    ? { trail: { dropped: trail.dropped, entries: trail.entries.map((e) => ({ ...e, label: e.label ? clip(redactSecrets(e.label), 80) : null })) } }
    : {};
  return { ...rest, ...shared, step: step ? clip(`${step.verb} ${redactSecrets(step.target)}`.trim(), 160) : null };
}

/**
 * "Pause after this lot" from the cloud's Runs page. Pausing only holds the next lot back, so listing
 * the sessions is enough; lifting a pause already in effect sends the next lot, as Run next lot does.
 */
function remotePause(sessionId: string, on: boolean): string | null {
  const { remoteSessions: listed, remoteRunNext } = settings.get();
  if (!listed) return 'Sessions on Orchia Cloud is turned off in Orchia on this computer.';
  const session = sessions.get(sessionId);
  if (!session) return 'This session is no longer running.';
  if (!on && session.info().queueHeld === 'paused' && !remoteRunNext) {
    return 'Run next lot from Orchia Cloud is turned off in Orchia on this computer: resume it there.';
  }
  return session.setPauseAfterLot(on);
}

/** "Start" on the cloud's Runs page. Only IDs arrive: the plan and its lots were written on this computer. */
function remoteStartRun(sessionId: string, readyId: string): string | null {
  const { remoteSessions: listed, remoteStartRuns: allowed } = settings.get();
  if (!listed || !allowed) return 'Start runs from Orchia Cloud is turned off in Orchia on this computer.';
  const session = sessions.get(sessionId);
  return session ? session.startFromCloud(readyId) : 'This run is no longer ready to start.';
}

/** "Run next lot" from the cloud's Devices page. Only IDs arrive: the prompt was written on this computer. */
function remoteRunNext(sessionId: string, itemId: string): string | null {
  const { remoteSessions: listed, remoteRunNext: allowed } = settings.get();
  if (!listed || !allowed) return 'Run next lot from Orchia Cloud is turned off in Orchia on this computer.';
  const session = sessions.get(sessionId);
  return session ? session.runNextFromCloud(itemId) : 'This is no longer next in Up next.';
}

/** When each security issue was first seen since Orchia started; secrets keep their own date. */
const findingSince = new Map<string, number>();

/** Open security issues for Orchia Cloud's Security page, cut to what Settings says is sent. */
function remoteSecurity(): RemoteFinding[] | null {
  if (!settings.get().remoteSecurity) return null;
  const projectName = (id: string) => clip(projects.get(id)?.name ?? '', 80);
  const since = (id: string) => findingSince.get(id) ?? (findingSince.set(id, Date.now()), Date.now());
  const sessionName = (id: string) => {
    const s = sessions.get(id);
    return s ? remoteName(s.name) : null;
  };

  const secretFindings = secrets.open().map((e): RemoteFinding => ({
    id: secretKey(e.fingerprint),
    category: 'secret',
    severity: e.severity,
    title: exposureText(e).title,
    detail: clip(exposureText(e).detail, 300),
    project: projectName(e.projectId),
    session: remoteName(e.sessionName),
    fixUrl: e.rotateUrl,
    since: e.firstSeenAt,
    triage: triage.get(secretKey(e.fingerprint)),
    fix: null,
  }));

  const configFindings = configNeeded().map(({ projectId, sessionId, risk }): RemoteFinding => {
    const id = configKey(projectId, risk.id, risk.shared);
    return {
      id,
      category: 'config',
      severity: risk.severity,
      title: risk.title,
      detail: clip(risk.detail, 300),
      project: risk.shared ? null : projectName(projectId),
      session: risk.shared ? null : sessionName(sessionId),
      fixUrl: null,
      since: since(id),
      triage: triage.get(id),
      fix: remoteFixOf(risk),
    };
  });

  // Every advisory that applies for sure, whatever its severity: the page is the full list, Needs you only the urgent ones.
  const cveSeen = new Set<string>();
  const cveFindings = latestSessions(false).flatMap((s) =>
    cachedConnectors(s.cwd).flatMap((c): RemoteFinding[] => {
      const note = connectorNote(c);
      if (!note || note.level === 'check') return [];
      const shared = c.source !== 'local' && c.source !== 'project';
      const id = cveKey(s.projectId, c.name, note.ids, shared);
      if (cveSeen.has(id)) return [];
      cveSeen.add(id);
      return [
        {
          id,
          category: 'cve',
          severity: note.severity,
          title: clip(`${note.tool}: ${note.summary}`, 200),
          detail: note.level === 'unfixed' ? 'No fix yet.' : `The version in use is affected. Fixed in ${note.fixedIn}.`,
          project: shared ? null : projectName(s.projectId),
          session: null,
          fixUrl: note.url,
          since: since(id),
          triage: triage.get(id),
          fix: null,
        },
      ];
    }),
  );

  return [...secretFindings, ...cveFindings, ...configFindings];
}

/** "All 4 lots done", "Lot 2/4 blocked: tests fail"; null outside a run of lots. Same words as the desktop notification. */
function lotRunText(info: SessionInfo): string | null {
  const run = info.lotRun;
  if (run?.state === 'done') return `All ${run.total} lots done`;
  if (run?.state !== 'blocked') return null;
  const reason = info.lotBlocked?.reason;
  return `Lot ${run.n}/${run.total} ${reason ? `blocked: ${reason}` : 'ended without saying it was done'}`;
}

/** Counts an answer that reached Claude, and shows the new totals in Settings. */
function countAnswer(source: AnswerSource) {
  answerCounts.add(source);
  broadcast();
}

/**
 * The fixes Orchia Cloud may ask for: only the ones that take a permission away from Claude.
 * Adding to .gitignore or turning on GitHub secret scanning stay on this computer.
 */
function remoteFixOf(risk: ConfigRisk): RemoteFix | null {
  if (risk.fix === 'deny-env') return 'block-env-reads';
  if (risk.fix === 'remove-allow' && risk.rule) return 'remove-allow';
  return null;
}

/** A fix from the cloud's Security page: the alert is looked up again here, as it is now. */
function remoteFix(findingId: string): string | null {
  if (!settings.get().remoteSecurity) return 'Security alerts in Orchia Cloud is turned off in Orchia on this computer.';
  const found = configNeeded().find((c) => c.key === findingId);
  if (!found) return 'Already fixed.';
  const fix = remoteFixOf(found.risk);
  if (!fix) return 'This one is fixed in Orchia on this computer.';
  try {
    if (fix === 'block-env-reads') denyEnvReads(found.cwd);
    else removeAllowRule(found.cwd, found.risk.rule!);
  } catch (err) {
    return (err as Error).message;
  }
  broadcast();
  return null;
}

// ---- Stack on Orchia Cloud ---------------------------------------------------
// The stack Claude mapped in each project (.orchia/stack.json, see stackDiscovery.ts), sent with
// "Stack on Orchia Cloud" on; the cloud's "Rescan with Claude" starts a discovery session here.

const stackInventories = new StackInventories();
const STACK_DISCOVERY_NAME = 'Stack discovery';
let stackRefreshing = false;

/** Reads the projects' inventories again where they changed, and sends them when they did. */
function refreshStack() {
  if (stackRefreshing || !settings.get().remoteStack) return;
  stackRefreshing = true;
  stackInventories
    .refresh(projects.list())
    .then((changed) => {
      if (changed) cloud.report();
    })
    .catch((err) => console.error('Could not read the stack inventories:', err))
    .finally(() => {
      stackRefreshing = false;
    });
}
setInterval(refreshStack, 60 * 1000).unref();
setImmediate(refreshStack);

function remoteStack(): RemoteStack[] | null {
  if (!settings.get().remoteStack) return null;
  return stackInventories.get();
}

// Registrars (Stack lot 5): read-only checks of the domains, with credentials kept on this computer.
const registrarStore = new RegistrarStore(CONFIG_DIR, () => broadcast());
const refreshRegistrars = () => {
  if (settings.get().remoteStack) registrarStore.refresh().catch((err) => console.error('Could not check the registrars:', err));
};
setInterval(refreshRegistrars, 60 * 60 * 1000).unref();
setImmediate(refreshRegistrars);

function remoteRegistrars(): RemoteRegistrar[] | null {
  if (!settings.get().remoteStack) return null;
  return registrarStore.report();
}

// Providers (Stack lot 6): quotas, renewals and security, read only, keys kept on this computer.
const providerStore = new ProviderStore(CONFIG_DIR, () => broadcast(), () => ({
  components: stackInventories.get().flatMap((s) => s.components),
  exposures: stackInventories.exposures(),
}));
const refreshProviders = () => {
  if (settings.get().remoteStack) providerStore.refresh().catch((err) => console.error('Could not check the providers:', err));
};
setInterval(refreshProviders, 10 * 60 * 1000).unref();
setTimeout(refreshProviders, 30 * 1000).unref();

function remoteProviders(): RemoteProviderCheck[] | null {
  if (!settings.get().remoteStack) return null;
  return providerStore.report();
}

/** "Rescan with Claude" from the cloud: a discovery session in the project, by its name. */
function remoteStackRescan(name: string): string | null {
  if (!settings.get().remoteStack) return 'Stack on Orchia Cloud is turned off in Orchia on this computer.';
  const found = findProject(projects.list(), name);
  if ('error' in found) return `No project "${clip(name, 100)}" in Orchia on this computer.`;
  const busy = [...sessions.values()].some((s) => s.projectId === found.project.id && s.name === STACK_DISCOVERY_NAME && s.status === 'running');
  if (busy) return 'A stack discovery is already running in this project.';
  try {
    const session = createSession(found.project.id);
    session.rename(STACK_DISCOVERY_NAME);
    session.sendWhenReady(discoveryPrompt());
  } catch (err) {
    return (err as Error).message;
  }
  return null;
}

/**
 * "Fix with Claude" from the cloud's Stack page (Stack lot 11): only the risk's facts arrive; the
 * lot is written here (stackFix.ts) and runs as a run of one lot, committed, which Runs follows.
 */
function remoteStackFix(msg: unknown): string | null {
  const { remoteStack: sent, remoteStackFix: allowed } = settings.get();
  if (!sent || !allowed) return 'Fix with Claude from Orchia Cloud is turned off in Orchia on this computer.';
  const fix = parseStackFix(msg);
  if (!fix) return 'Malformed request';
  const found = findProject(projects.list(), fix.project);
  if ('error' in found) return `No project "${clip(fix.project, 100)}" in Orchia on this computer.`;
  const busy = [...sessions.values()].some((s) => s.projectId === found.project.id && s.name === fix.name && s.status === 'running');
  if (busy) return 'This fix is already running in this project.';
  try {
    const session = createSession(found.project.id);
    session.rename(fix.name);
    session.startLots([fixLot(fix)]);
  } catch (err) {
    return (err as Error).message;
  }
  return null;
}

/** A provider write asked from the cloud (Stack lot 11): only with the write token given for it here. */
async function remoteProviderAction(provider: string, action: string, target: string): Promise<string | null> {
  if (!settings.get().remoteStack) return 'Stack on Orchia Cloud is turned off in Orchia on this computer.';
  if (action === 'auto-renew') return registrarStore.act(provider, action, target);
  if (action === 'keep-awake' || action === 'restore') return providerStore.act(provider, action, target);
  return 'Unknown action';
}

// ---- Live state -------------------------------------------------------------
// Every client keeps one events socket open and receives the whole state on
// each change. The state is tiny, so this beats keeping diffs in sync.

const eventClients = new Set<WebSocket>();

/** Plan usage limits, as last reported by any session: they are shared by the whole account. */
let limits: RateLimits | null = null;

function state() {
  return {
    t: 'state',
    projects: projects.list().map((p) => ({ ...p, icon: projectIcon(p.path, p.iconChoice)?.version })),
    sessions: [...sessions.values()].map((s) => s.info()),
    limits,
    settings: settings.get(),
    cloud: cloud.get(),
    answerCounts: answerCounts.get(),
    signInNeeded: signInNeeded(),
    securityNeeded: securityNeeded(),
    secretsExposed: secrets.open().map((e) => {
      const key = secretKey(e.fingerprint);
      return { ...e, key, triage: triage.get(key), later: later.isLater(key, e.lastSeenAt) };
    }),
    // Revoked in the last 90 days, for the Security list's history.
    secretsResolved: secrets.list().filter((e) => e.resolvedAt).map((e) => ({ ...e, key: secretKey(e.fingerprint) })),
    configNeeded: configNeeded(),
    pullRequestsNeeded: pullRequestsNeeded(),
    scheduled: schedule.list(),
  };
}

/** The token to send to a connector: the one its service's CLI holds, or one pasted. Checked with the server first. */
async function tokenFrom(server: { type: 'http' | 'sse'; url: string }, body: any): Promise<string | null> {
  const token = body.useCli === true ? await cliToken(server.url) : typeof body.token === 'string' ? body.token.trim().replace(/^Bearer\s+/i, '') : '';
  if (body.useCli === true && !token) throw new Error('The CLI is not signed in any more. Paste a token instead.');
  if (!token) return null;
  if (!/^[\x21-\x7e]{8,4096}$/.test(token)) throw new Error("That doesn't look like a token");
  await checkToken(server.url, server.type, token);
  return token;
}

/** Connectors that wait for the user to sign in, in projects with a running session (the latest one, to open). */
function signInNeeded() {
  const latest = new Map<string, Session>();
  for (const s of sessions.values()) {
    if (s.status !== 'running') continue;
    const seen = latest.get(s.projectId);
    if (!seen || s.createdAt > seen.createdAt) latest.set(s.projectId, s);
  }
  // A connector of the account, the user or a plugin signs in once for every project: one row, not one per project.
  const sharedSeen = new Set<string>();
  return [...latest.values()].flatMap((s) => {
    const started = signInsFor(s.cwd);
    return cachedConnectors(s.cwd)
      .filter((c) => (c.state === 'needs-auth' || c.state === 'needs-token') && !c.duplicateOf)
      .filter((c) => {
        if (c.source === 'local' || c.source === 'project') return true;
        if (sharedSeen.has(c.name)) return false;
        sharedSeen.add(c.name);
        return true;
      })
      .map((c) => ({
        sessionId: s.id,
        projectId: s.projectId,
        name: c.name,
        label: c.label,
        shared: c.source !== 'local' && c.source !== 'project',
        needs: c.state === 'needs-token' ? 'token' : 'signin',
        signingIn: started[c.name]?.done === false,
        error: started[c.name]?.error ?? null,
      }));
  });
}

// A sign-in that is needed shows in "Needs you" as soon as a check finds it.
onConnectorsChecked(() => broadcast());

/**
 * Connectors with a high or critical advisory that applies for sure (the version in use is
 * affected, or there is no fix yet), for "Needs you". One row per connector and project.
 */
function securityNeeded() {
  const latest = new Map<string, Session>();
  for (const s of sessions.values()) {
    const seen = latest.get(s.projectId);
    if (!seen || s.createdAt > seen.createdAt) latest.set(s.projectId, s);
  }
  const shared = new Set<string>();
  return [...latest.values()].flatMap((s) =>
    cachedConnectors(s.cwd).flatMap((c) => {
      const note = connectorNote(c);
      if (!note || note.level === 'check' || (note.severity !== 'high' && note.severity !== 'critical')) return [];
      const isShared = c.source !== 'local' && c.source !== 'project';
      if (isShared && shared.has(c.name)) return [];
      shared.add(c.name);
      const key = cveKey(s.projectId, c.name, note.ids, isShared);
      return [{ sessionId: s.id, projectId: s.projectId, name: c.name, label: c.label, shared: isShared, note, key, triage: triage.get(key), later: later.isLater(key) }];
    }),
  );
}

/** The newest session of each project, to read the project's connectors and settings through. */
function latestSessions(runningOnly: boolean): Session[] {
  const latest = new Map<string, Session>();
  for (const s of sessions.values()) {
    if (runningOnly && s.status !== 'running') continue;
    const seen = latest.get(s.projectId);
    if (!seen || s.createdAt > seen.createdAt) latest.set(s.projectId, s);
  }
  return [...latest.values()];
}

/**
 * Permission settings that let Claude do more than expected (any shell command, no prompts,
 * readable .env files), for "Needs you". One row per project, and once for the user's settings.
 */
function configNeeded() {
  const shared = new Set<string>();
  return latestSessions(true).flatMap((s) =>
    [...configRisks(s.cwd), ...repoScanner.get(s.cwd)]
      .filter((r) => !r.shared || (!shared.has(r.id) && shared.add(r.id)))
      .map((risk) => {
        const key = configKey(s.projectId, risk.id, risk.shared);
        return { sessionId: s.id, projectId: s.projectId, cwd: s.cwd, risk, key, triage: triage.get(key), later: later.isLater(key) };
      }),
  );
}

/** The pull request of each running session's branch, with gh: CI failed, changes requested, merged. */
const pullRequests = new PullRequestWatcher(() => {
  // One session per folder, the newest, so two sessions in the same folder show one card.
  const byCwd = new Map<string, Session>();
  for (const s of sessions.values()) {
    if (s.status !== 'running') continue;
    const seen = byCwd.get(s.cwd);
    if (!seen || s.createdAt > seen.createdAt) byCwd.set(s.cwd, s);
  }
  return [...byCwd.values()];
}, () => broadcast());
pullRequests.start();

/** The evidence comment, for the projects that turned it on. */
new PrEvidencePublisher(() =>
  evidenceSources(
    [...sessions.values()].map((s) => ({
      id: s.id,
      projectId: s.projectId,
      cwd: s.cwd,
      turns: s.turns,
      row: {
        // Not the session's name: it can be the start of its first prompt.
        session: s.claudeSessionId.slice(0, 8),
        model: s.model,
        costUsd: s.usage?.costUsd ?? null,
        approved: s.approved,
      },
    })),
    (projectId) => projects.get(projectId)?.prEvidence === true,
    (cwd) => pullRequests.pullRequestOf(cwd),
  ),
).start();

/** Issues labelled orchia:go or orchia:plan on GitHub go into the Up next of their project's newest session. */
const issueLabels = new IssueLabelWatcher({
  sessions: () => latestSessions(true).map((s) => ({ id: s.id, projectId: s.projectId, cwd: s.cwd, queued: s.info().queue.map((q) => q.text) })),
  enqueue: (sessionId, text) => sessions.get(sessionId)?.enqueue(text),
});
issueLabels.start();

function pullRequestsNeeded() {
  return pullRequests.needs().map((n) => ({ ...n, later: pullRequestsLater.isLater(n.key) }));
}

/** What each project has in git that it shouldn't (tracked .env files, keys, secrets); scanned in the background. */
const repoScanner = new RepoScanner(() => broadcast());
// A project that stays open gets its daily scan even when nothing else changes.
setInterval(() => latestSessions(true).forEach((s) => repoScanner.get(s.cwd)), 60 * 60 * 1000).unref();

// The catalog of advisories: at start, then once a day.
refreshAdvisories().then(broadcast);
refreshUsage().catch((err) => console.error('Could not add up token use:', err));
setInterval(() => refreshUsage().catch((err) => console.error('Could not add up token use:', err)), USAGE_REFRESH_MS).unref();
setInterval(() => refreshAdvisories().then(broadcast), 60 * 60 * 1000).unref();
// Scheduled prompts come due on the minute. The UI reminds the user; the ones marked to run
// go to Up next by themselves, if Settings allows it. Only at the moment they come due:
// one missed while Orchia was closed, or already due when the setting is turned on, waits for the user.
setInterval(() => {
  const due = schedule.tick();
  if (!due.length) return;
  if (settings.get().scheduledRun) {
    for (const item of due.filter((i) => i.run)) {
      try {
        schedule.markStarted(item.id, sendScheduled(item.id));
      } catch (err) {
        // Its project is gone, or Claude did not start: it stays due, as a reminder.
        console.warn(`Could not start the scheduled prompt "${item.title}": ${(err as Error).message}`);
      }
    }
  }
  broadcast();
}, 30 * 1000).unref();

/** Puts a scheduled prompt in Up next of the project's newest running session, or of a new one; returns that session. */
function sendScheduled(id: string): string {
  const item = schedule.get(id);
  if (!item) throw new HttpError(404, 'This scheduled prompt is gone');
  if (!projects.get(item.projectId)) throw new HttpError(404, 'Its project is not in Orchia any more');
  const session = latestSessions(true).find((s) => s.projectId === item.projectId) ?? createSession(item.projectId);
  session.enqueue(item.text);
  return session.id;
}

/** "Run now": sent, so it leaves the list. */
function runScheduled(id: string): string {
  const sessionId = sendScheduled(id);
  schedule.remove(id);
  broadcast();
  return sessionId;
}

/** Push the new state to every client and persist the sessions. */
function broadcast() {
  const msg = JSON.stringify(state());
  for (const ws of eventClients) if (ws.readyState === ws.OPEN) ws.send(msg);
  sessionStore.save(() => [...sessions.values()].map((s) => s.record()));
  cloud.report();
}

// Project icons are looked for in the background; send the state again when one shows up.
onIconsChange(() => broadcast());

function addSession(session: Session) {
  session.on('change', broadcast);
  session.on('change', restartQuietOnes);
  session.on('lot-result', (result: LotResult) => sendLotResult(session, result));
  sessions.set(session.id, session);
}

/** A lot that just ended, for Orchia Cloud's run page, with "Sessions on Orchia Cloud" on. */
function sendLotResult(session: Session, r: LotResult) {
  if (!settings.get().remoteSessions) return;
  cloud.lotResult({
    ...r,
    sessionId: session.id,
    session: remoteName(session.name),
    project: clip(projects.get(session.projectId)?.name ?? '', 80),
    // Claude's words can quote a token it saw: only their masked form leaves.
    reason: r.reason === null ? null : clip(redactSecrets(r.reason), 200),
    summary: r.summary === null ? null : clip(redactSecrets(r.summary), 600),
  });
}

/** Sessions to restart once quiet, so a connector change reaches them ("Restart by itself"). */
const restartWhenQuiet = new Set<Session>();

/** Connectors load when claude starts: every running session of the project needs a restart. */
function connectorsChanged(session: Session) {
  connectorsChangedIn(session.projectId);
}

/** The project's running sessions pick the change up once they are quiet, if Settings says so. */
function connectorsChangedIn(projectId: string) {
  if (!settings.get().restartAfterConnectorChange) return;
  for (const s of sessions.values()) if (s.projectId === projectId && s.status === 'running') restartWhenQuiet.add(s);
  restartQuietOnes();
}

function restartQuietOnes() {
  for (const s of restartWhenQuiet) {
    if (s.status !== 'running') restartWhenQuiet.delete(s);
    else if (s.isQuiet()) {
      restartWhenQuiet.delete(s);
      s.restart({ fresh: false, hasTranscript: hasTranscript(s.claudeSessionId) });
    }
  }
}
// Typing pauses end without any event.
setInterval(restartQuietOnes, 5000).unref();

/** null (or missing) keeps Claude Code's default; anything else must be a known value. */
function parseChoices(body: any): LaunchChoices {
  const model = body.model ?? null;
  const effort = body.effort ?? null;
  if (model !== null && !isModelAlias(model)) throw new HttpError(400, 'Unknown model');
  if (effort !== null && !isEffortLevel(effort)) throw new HttpError(400, 'Unknown effort level');
  // Absent keeps the session's mode; null goes back to Claude Code's own default.
  if (!('permissionMode' in body)) return { modelChoice: model, effortChoice: effort };
  const mode = body.permissionMode ?? null;
  if (mode !== null && !isPermissionMode(mode)) throw new HttpError(400, 'Unknown permission mode');
  return { modelChoice: model, effortChoice: effort, permissionMode: mode };
}

/** New sessions start from the settings; the request can override model and effort. */
function createSession(projectId: string, cols?: number, rows?: number, choices?: Partial<LaunchChoices>, copy?: { name: string; copy: SessionCopy }, startedBy?: StartedBy): Session {
  const project = projects.get(projectId);
  if (!project) throw new HttpError(404, 'Project not found');
  const defaults = settings.get();
  const session = new Session({
    projectId: project.id,
    cwd: project.path,
    name: copy?.name ?? nextSessionName(projectId),
    copy: copy?.copy,
    startedBy,
    hookSettings,
    cols,
    rows,
    modelChoice: choices?.modelChoice ?? defaults.model,
    effortChoice: choices?.effortChoice ?? defaults.effort,
    permissionMode: defaults.permissionMode,
    remoteControl: defaults.remoteControl,
  });
  addSession(session);
  broadcast();
  projectConnectors(session.cwd).catch(() => {});
  return session;
}

function nextSessionName(projectId: string): string {
  const taken = new Set([...sessions.values()].filter((s) => s.projectId === projectId).map((s) => s.name));
  let n = 1;
  while (taken.has(`Session ${n}`)) n++;
  return `Session ${n}`;
}

/**
 * "+ New session": in the project folder, or in its own copy when another
 * session is already at work there. With the project's mode at "ask" (the
 * default), the answer is a question for the UI: `{ choose: { busy } }`.
 */
async function newSession(body: any) {
  const project = projects.get(String(body.projectId ?? ''));
  if (!project) throw new HttpError(404, 'Project not found');
  const where = body.where === 'copy' || body.where === 'same' ? body.where : null;
  if (where && body.remember === true) projects.setCopyMode(project.id, where);
  const busy = [...sessions.values()].filter((s) => s.projectId === project.id && !s.copy && s.status === 'running').map((s) => s.name);
  const mode = project.copyMode ?? 'ask';
  const copyable = where !== 'same' && mode !== 'same' && (where === 'copy' || mode === 'copy' || busy.length > 0) && (await canCopy(project.path));
  if (!where && copyable && mode === 'ask') return { choose: { busy } };
  const choices = parseChoices(body);
  if (!copyable) return createSession(project.id, body.cols, body.rows, choices).info();
  const name = nextSessionName(project.id);
  let copy: SessionCopy;
  try {
    copy = await createCopy(project.path, name);
  } catch (err) {
    throw new HttpError(500, `Could not make a copy of the project: ${(err as Error).message}`);
  }
  return createSession(project.id, body.cols, body.rows, choices, { name, copy }).info();
}

// ---- Sessions started by another session's Claude (plugin MCP server) --------

/** The session calling from the plugin's MCP server, by its own token; never the UI or another program. */
function callingSession(req: http.IncomingMessage): Session {
  const session = reportingSession(req);
  if (!session) throw new HttpError(403, 'Only a session started by Orchia can do this');
  return session;
}

/**
 * Claude asked to hand work to another project: a session there, in its own copy when
 * another one is busy in the folder (no one is around to answer "ask"), with the prompt queued.
 */
async function startSessionFor(from: Session, body: any) {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) throw new HttpError(400, 'Give the prompt the new session should work on');
  if (prompt.length > 20000) throw new HttpError(400, 'The prompt is too long (20,000 characters at most)');
  const found = findProject(projects.list(), String(body.project ?? ''));
  if ('error' in found) throw new HttpError(404, found.error);
  const project = found.project;
  const busy = [...sessions.values()].some((s) => s.projectId === project.id && !s.copy && s.status === 'running');
  const mode = project.copyMode ?? 'ask';
  const wantsCopy = mode === 'copy' || (mode !== 'same' && busy);
  const startedBy: StartedBy = { sessionId: from.id, projectId: from.projectId, name: from.name };
  let session: Session;
  if (wantsCopy && (await canCopy(project.path))) {
    const name = nextSessionName(project.id);
    let copy: SessionCopy;
    try {
      copy = await createCopy(project.path, name);
    } catch (err) {
      throw new HttpError(500, `Could not make a copy of the project: ${(err as Error).message}`);
    }
    session = createSession(project.id, undefined, undefined, undefined, { name, copy }, startedBy);
  } else {
    session = createSession(project.id, undefined, undefined, undefined, undefined, startedBy);
  }
  session.enqueue(prompt);
  return { ...startedReport(session), project: project.name };
}

/** What the calling Claude learns about a session it started: enough to follow it, nothing more. */
function startedReport(session: Session) {
  const info = session.info();
  return {
    sessionId: info.id,
    name: info.name,
    status: info.status,
    activity: info.activity,
    detail: info.detail,
    waitingForUser: !!info.permission || !!info.summary?.question,
    queued: info.queue.length,
    copy: info.copy ? { branch: info.copy.branch, path: info.copy.path } : null,
    lastTurn: info.summary,
  };
}

// Sessions from the previous run come back suspended; the UI resumes them when shown.
for (const record of sessionStore.load()) {
  const project = projects.get(record.projectId);
  if (!project) continue;
  addSession(new Session({ projectId: project.id, cwd: project.path, name: record.name, hookSettings, restore: record }));
}

function closeSession(session: Session) {
  session.dispose();
  sessions.delete(session.id);
  // An untouched copy goes with its session; one with work stays, branch and folder, for git.
  const copy = session.copy;
  const project = projects.get(session.projectId);
  if (copy && project) {
    copyIsEmpty(copy)
      .then((empty) => (empty ? removeCopy(project.path, copy) : undefined))
      .catch(() => {});
  }
}

/** The session and project of a copy, for the review routes. */
function copyOf(id: string) {
  const session = findSession(id);
  const project = projects.get(session.projectId);
  if (!session.copy || !project) throw new HttpError(400, 'This session does not work in its own copy');
  return { session, project, copy: session.copy };
}

const isBusy = (s: Session) => s.status === 'running' && (s.activity === 'working' || s.activity === 'waiting');

// ---- HTTP -------------------------------------------------------------------

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// The server spawns processes, so only accept requests coming from our own UI.
// Checking Host blocks DNS rebinding; checking Origin blocks cross-site requests.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
const ALLOWED_PORTS = new Set([String(PORT), String(DEV_WEB_PORT)]);

function isTrusted(req: http.IncomingMessage): boolean {
  const host = req.headers.host ?? '';
  if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ''))) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return LOCAL_HOSTS.has(url.hostname) && ALLOWED_PORTS.has(url.port);
  } catch {
    return false;
  }
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Expected application/json');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

/** A raw request body, refused past `max` bytes. */
async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, `Too large (max ${Math.round(max / 1024 / 1024)} MB)`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function findSession(id: string): Session {
  const session = sessions.get(id);
  if (!session) throw new HttpError(404, 'Session not found');
  return session;
}

type Handler = (req: http.IncomingMessage, url: URL, params: string[]) => Promise<unknown> | unknown;

const routes: [string, RegExp, Handler][] = [
  ['GET', /^\/api\/state$/, () => state()],

  // Decides about a security alert: `fixed` (a secret was revoked; a CVE or a setting fixes itself
  // once the problem is gone), `accepted` (with a note, for 90 days), `false-positive`, or `open` again.
  ['POST', /^\/api\/findings\/triage$/, async (req) => {
    const body = await readJson(req);
    const key = typeof body.key === 'string' && body.key.length <= 500 && /^(secret|config|cve):/.test(body.key) ? body.key : null;
    if (!key) throw new HttpError(400, 'Expected { key, status }');
    const note = typeof body.note === 'string' ? body.note : '';
    const fingerprint = key.startsWith('secret:') ? key.slice('secret:'.length) : null;
    try {
      switch (body.status) {
        case 'fixed':
          if (!fingerprint) throw new Error('This one is fixed once the problem is gone: Orchia sees it on its own.');
          triage.clear(key);
          secrets.setResolved(fingerprint, true);
          break;
        case 'accepted':
        case 'false-positive':
          triage.set(key, body.status, note);
          break;
        case 'open':
          triage.clear(key);
          if (fingerprint) secrets.setResolved(fingerprint, false);
          break;
        default:
          throw new Error('status must be fixed, accepted, false-positive or open');
      }
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    broadcast();
    return { ok: true };
  }],

  // "Later": out of Needs you on this computer, with no decision (Orchia Cloud keeps it open).
  ['POST', /^\/api\/findings\/later$/, async (req) => {
    const body = await readJson(req);
    const key = typeof body.key === 'string' && body.key.length <= 500 && /^(secret|config|cve):/.test(body.key) ? body.key : null;
    if (!key || typeof body.later !== 'boolean') throw new HttpError(400, 'Expected { key, later }');
    later.set(key, body.later);
    broadcast();
    return { ok: true };
  }],

  // A pull request card: hand it to Claude in its session (Up next), or put it off until the next commit's result.
  ['POST', /^\/api\/pull-requests\/(send|later)$/, async (req, _url, [action]) => {
    const body = await readJson(req);
    const need = typeof body.key === 'string' ? pullRequests.needs().find((n) => n.key === body.key) : undefined;
    if (!need) throw new HttpError(404, 'This pull request has nothing waiting any more');
    if (action === 'send') {
      const prompt = promptFor(need);
      if (!prompt) throw new HttpError(400, 'Nothing to send to Claude for this one');
      findSession(need.sessionId).enqueue(prompt);
    }
    pullRequestsLater.set(need.key, true);
    broadcast();
    return { ok: true };
  }],

  ['POST', /^\/api\/secrets\/([\w-]+)\/resolve$/, (_req, _url, [id]) => {
    try {
      secrets.resolve(id);
    } catch (err) {
      throw new HttpError(404, (err as Error).message);
    }
    broadcast();
    return { ok: true };
  }],

  ['POST', /^\/api\/projects$/, async (req) => {
    const body = await readJson(req);
    try {
      const project = projects.add(String(body.path ?? ''));
      broadcast();
      return project;
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }],
  ['GET', /^\/api\/projects\/clone$/, async (_req, url) => {
    try {
      return await cloneTarget(url.searchParams.get('url') ?? '', projects.list());
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }],
  ['POST', /^\/api\/projects\/clone$/, async (req) => {
    const body = await readJson(req);
    // Closing the palette or the tab stops the clone.
    const stop = new AbortController();
    const onClose = () => stop.abort();
    req.socket.once('close', onClose);
    try {
      const project = projects.add(await cloneRepo(String(body.url ?? ''), projects.list(), stop.signal));
      broadcast();
      return project;
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    } finally {
      req.socket.off('close', onClose);
    }
  }],
  ['POST', /^\/api\/projects\/order$/, async (req) => {
    const body = await readJson(req);
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string')) {
      throw new HttpError(400, 'Expected { ids: string[] }');
    }
    projects.reorder(ids);
    broadcast();
    return { ok: true };
  }],
  ['GET', /^\/api\/projects\/([\w-]+)\/icons$/, (_req, _url, [id]) => {
    const project = projects.get(id);
    if (!project) throw new HttpError(404, 'No such project');
    const candidates = iconCandidatesNow(project.path).map(({ id, label, version }) => ({ id, label, version }));
    return { choice: project.iconChoice ?? null, candidates };
  }],
  ['PUT', /^\/api\/projects\/([\w-]+)\/icon$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    const choice = body.choice;
    if (choice !== null && (typeof choice !== 'string' || choice.length > 600)) {
      throw new HttpError(400, 'Expected { choice: string | null }');
    }
    const project = projects.get(id);
    if (!project) throw new HttpError(404, 'No such project');
    if (choice && choice !== 'none' && !iconCandidates(project.path).some((c) => c.id === choice)) {
      throw new HttpError(400, 'This icon is no longer in the project folder.');
    }
    projects.setIconChoice(id, choice);
    broadcast();
    return { ok: true };
  }],
  ['PATCH', /^\/api\/projects\/([\w-]+)$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    if ('prEvidence' in body ? typeof body.prEvidence !== 'boolean' : !isCopyMode(body.copyMode)) {
      throw new HttpError(400, 'Expected { copyMode: "ask" | "copy" | "same" } or { prEvidence: boolean }');
    }
    try {
      if ('prEvidence' in body) projects.setPrEvidence(id, body.prEvidence);
      else projects.setCopyMode(id, body.copyMode);
    } catch (err) {
      throw new HttpError(404, (err as Error).message);
    }
    broadcast();
    return { ok: true };
  }],
  ['DELETE', /^\/api\/projects\/([\w-]+)$/, (_req, _url, [id]) => {
    for (const s of sessions.values()) if (s.projectId === id) closeSession(s);
    projects.remove(id);
    schedule.removeProject(id);
    broadcast();
    return { ok: true };
  }],

  ['POST', /^\/api\/scheduled$/, async (req) => {
    const body = await readJson(req);
    let input;
    try {
      input = parseScheduled(body, false);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    if (!projects.get(input.projectId)) throw new HttpError(404, 'Project not found');
    const item = schedule.add(input);
    broadcast();
    return item;
  }],
  ['PATCH', /^\/api\/scheduled\/([\w-]+)$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    let patch;
    try {
      patch = parseScheduled(body, true);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const item = schedule.update(id, patch);
    if (!item) throw new HttpError(404, 'This scheduled prompt is gone');
    broadcast();
    return item;
  }],
  // Skipped: it leaves the list without running.
  ['DELETE', /^\/api\/scheduled\/([\w-]+)$/, (_req, _url, [id]) => {
    if (!schedule.remove(id)) throw new HttpError(404, 'This scheduled prompt is gone');
    broadcast();
    return { ok: true };
  }],
  ['POST', /^\/api\/scheduled\/([\w-]+)\/run$/, (_req, _url, [id]) => ({ sessionId: runScheduled(id) })],
  // The dated steps of Claude's last answer: the ones kept go to Scheduled, and the offer goes away (none kept: dismissed).
  ['POST', /^\/api\/sessions\/([\w-]+)\/dated$/, async (req, _url, [id]) => {
    const session = findSession(id);
    const body = await readJson(req);
    if (!Array.isArray(body.steps)) throw new HttpError(400, 'Expected { steps }');
    let inputs;
    try {
      inputs = body.steps.map((s: any) => parseScheduled({ ...s, projectId: session.projectId }, false));
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    for (const input of inputs) schedule.add(input);
    session.answerDated = null;
    broadcast();
    return { ok: true, scheduled: inputs.length };
  }],

  ['POST', /^\/api\/sessions$/, async (req) => {
    const body = await readJson(req);
    return newSession(body);
  }],

  // Called by the plugin's MCP server, with the calling session's own token.
  ['GET', /^\/api\/agent\/projects$/, (req) => {
    const from = callingSession(req);
    return projects.list().map((p) => ({ name: p.name, path: p.path, current: p.id === from.projectId }));
  }],
  ['POST', /^\/api\/agent\/sessions$/, async (req) => {
    const from = callingSession(req);
    const session = await startSessionFor(from, await readJson(req));
    return session;
  }],
  ['GET', /^\/api\/agent\/sessions\/([\w-]+)$/, (req, _url, [id]) => {
    const from = callingSession(req);
    const session = sessions.get(id);
    // Only the sessions this one started: a Claude cannot read the others.
    if (!session || session.startedBy?.sessionId !== from.id) throw new HttpError(404, 'No session with this id was started from here');
    return startedReport(session);
  }],

  ['PATCH', /^\/api\/settings$/, async (req) => {
    const body = await readJson(req);
    const patch: Record<string, unknown> = {};
    for (const key of ['model', 'effort', 'permissionMode', 'compactBetweenTasks', 'restartAfterConnectorChange', 'scheduledRun', 'remoteControl', 'remoteNeeds', 'remoteSecurity', 'remoteSessions', 'remoteRunNext', 'remoteStartRuns', 'remoteUsage', 'remoteDietActions', 'remoteTrail', 'remoteStack']) if (key in body) patch[key] = body[key] ?? null;
    try {
      settings.update(patch);
      if ('remoteUsage' in patch || 'remoteDietActions' in patch) refreshUsage().catch((err) => console.error('Could not add up token use:', err));
      if ('remoteStack' in patch) {
        refreshStack();
        refreshRegistrars();
        refreshProviders();
      }
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    broadcast();
    return settings.get();
  }],
  ['POST', /^\/api\/cloud\/pair$/, async () => {
    try {
      return await cloud.pair();
    } catch (err) {
      throw new HttpError(502, (err as Error).message.startsWith('Orchia Cloud') ? (err as Error).message : 'Could not reach Orchia Cloud. Check your connection.');
    }
  }],
  ['POST', /^\/api\/cloud\/cancel$/, () => {
    cloud.cancelPairing();
    return cloud.get();
  }],
  // Registrars for Orchia Cloud's Renewals & domains (Stack lot 5). Secrets never come back to the page.
  ['GET', /^\/api\/registrars$/, () => registrarStore.list()],
  ['PUT', /^\/api\/registrars\/([\w-]+)$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    try {
      await registrarStore.set(id, body && typeof body === 'object' ? body : {});
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return registrarStore.list();
  }],
  ['DELETE', /^\/api\/registrars\/([\w-]+)$/, (_req, _url, [id]) => {
    registrarStore.remove(id);
    return registrarStore.list();
  }],
  ['POST', /^\/api\/registrars\/refresh$/, async () => {
    await registrarStore.refresh(true);
    return registrarStore.list();
  }],
  // Providers for the Stack's quotas, renewals and security (Stack lot 6), the same shape as registrars.
  ['GET', /^\/api\/providers$/, () => providerStore.list()],
  ['PUT', /^\/api\/providers\/([\w-]+)$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    try {
      await providerStore.set(id, body && typeof body === 'object' ? body : {});
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return providerStore.list();
  }],
  ['DELETE', /^\/api\/providers\/([\w-]+)$/, (_req, _url, [id]) => {
    providerStore.remove(id);
    return providerStore.list();
  }],
  ['POST', /^\/api\/providers\/refresh$/, async () => {
    await providerStore.refresh(true);
    return providerStore.list();
  }],
  ['DELETE', /^\/api\/cloud$/, async () => {
    await cloud.disconnect();
    return cloud.get();
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/config$/, async (req, _url, [id]) => {
    const session = findSession(id);
    const choices = parseChoices(await readJson(req));
    // Relaunching mid-turn would cut Claude off; the UI only offers this when idle.
    if (session.status === 'running' && (session.activity === 'working' || session.activity === 'waiting')) {
      throw new HttpError(409, 'Claude is busy. Try again once it is idle.');
    }
    session.configure(choices, hasTranscript(session.claudeSessionId));
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/remote-control$/, async (req, _url, [id]) => {
    const session = findSession(id);
    const body = await readJson(req);
    if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
    // Turning it on or off relaunches claude, which would cut a turn or a pending request.
    if (session.status === 'running' && (session.activity === 'working' || session.activity === 'waiting')) {
      throw new HttpError(409, 'Claude is busy. Try again once it is idle.');
    }
    session.setRemoteControl(body.on, hasTranscript(session.claudeSessionId));
    broadcast();
    return { ok: true };
  }],
  ['PATCH', /^\/api\/sessions\/([\w-]+)$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    const name = String(body.name ?? '').trim().slice(0, 60);
    if (!name) throw new HttpError(400, 'Name is required');
    findSession(id).rename(name);
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/seen$/, (_req, _url, [id]) => {
    findSession(id).markSeen();
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/resume$/, (_req, _url, [id]) => {
    const session = findSession(id);
    session.resume(hasTranscript(session.claudeSessionId));
    projectConnectors(session.cwd).catch(() => {});
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/stop$/, (_req, _url, [id]) => {
    if (!findSession(id).stop()) throw new HttpError(409, 'Claude is not working');
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/restart$/, async (req, _url, [id]) => {
    const session = findSession(id);
    const body = await readJson(req);
    session.restart({ fresh: body.fresh === true, hasTranscript: hasTranscript(session.claudeSessionId) });
    return { ok: true };
  }],
  // An image pasted or dropped on the terminal: saved for Claude Code, which gets its path.
  ['POST', /^\/api\/sessions\/([\w-]+)\/paste$/, async (req, _url, [id]) => {
    findSession(id);
    const type = String(req.headers['content-type'] ?? '');
    if (!isPasteType(type)) throw new HttpError(415, 'Only PNG, JPEG, GIF and WebP images can be pasted');
    return { path: savePaste(await readBody(req, MAX_PASTE_BYTES), type) };
  }],
  // Skills: per project, since Claude Code has no per-session skills (see skills.ts).
  ['GET', /^\/api\/sessions\/([\w-]+)\/skills$/, async (_req, _url, [id]) => {
    const session = findSession(id);
    const skills = await projectSkills(session.cwd);
    const dismissed = projects.get(session.projectId)?.dismissedSkills ?? [];
    return { skills: skills.map((s) => ({ ...s, security: skillNote(s) })), lastUsed: session.lastSkill, suggested: suggestSkills(session.cwd, skills, dismissed).length };
  }],
  ['GET', /^\/api\/sessions\/([\w-]+)\/skills\/available$/, async (_req, _url, [id]) => {
    const session = findSession(id);
    const have = await projectSkills(session.cwd);
    const installed = new Set(have.filter((s) => s.kind === 'plugin').map((s) => s.id.slice('plugin:'.length)));
    const dismissed = projects.get(session.projectId)?.dismissedSkills ?? [];
    const [plugins, suggested] = await Promise.all([
      pluginCatalog(session.cwd).catch(() => []),
      suggestionsWithStars(session.cwd, have, dismissed),
    ]);
    return {
      suggested,
      catalog: catalogSkills(have),
      elsewhere: skillsElsewhere(session.cwd, projects.list(), have),
      plugins: plugins.filter((p) => !installed.has(p.id)),
    };
  }],
  // The skills in a pasted GitHub link, before adding some.
  ['GET', /^\/api\/sessions\/([\w-]+)\/skills\/github$/, async (_req, url, [id]) => {
    const session = findSession(id);
    try {
      const [preview, have] = await Promise.all([previewRepo(url.searchParams.get('source') ?? ''), projectSkills(session.cwd)]);
      const names = new Set(have.filter((s) => s.kind === 'skill').map((s) => s.name));
      return { ...preview, skills: preview.skills.map((s) => ({ ...s, added: names.has(s.name) })) };
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/skills$/, async (req, _url, [id]) => {
    const session = findSession(id);
    const body = await readJson(req);
    const scope = body.scope === 'all' ? 'all' : 'project';
    try {
      switch (body.action) {
        case 'toggle':
          await setEnabled(session.cwd, String(body.id), body.on === true);
          return { ok: true, reload: String(body.id).startsWith('plugin:') };
        case 'copy':
          copySkill(session.cwd, String(body.path), scope);
          return { ok: true, reload: false };
        case 'import': {
          const names = Array.isArray(body.names) ? body.names.map(String) : [];
          await importSkills(session.cwd, String(body.source ?? ''), names, scope);
          return { ok: true, reload: false };
        }
        case 'install':
          await installPlugin(session.cwd, String(body.id), scope);
          return { ok: true, reload: true };
        case 'dismiss':
          projects.dismissSkill(session.projectId, String(body.name ?? ''));
          broadcast();
          return { ok: true };
        case 'reload':
          // Typed into the prompt, so only between turns.
          if (session.status !== 'running' || (session.activity !== 'idle' && session.activity !== 'starting')) throw new Error('Wait until Claude is idle');
          session.typeLine('/reload-plugins');
          return { ok: true };
        case 'create': {
          const description = String(body.description ?? '').trim();
          if (!description) throw new Error('Describe what the skill should do');
          const writer = createSession(session.projectId);
          writer.rename('New skill');
          writer.sendWhenReady(newSkillPrompt(session.cwd, description, scope));
          return { ok: true, sessionId: writer.id };
        }
      }
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    throw new HttpError(400, 'Unknown action');
  }],
  // Connectors (MCP servers): per project too, see mcp.ts. `fresh` waits for a new health check.
  ['GET', /^\/api\/sessions\/([\w-]+)\/connectors$/, async (_req, url, [id]) => {
    const session = findSession(id);
    const { connectors, checkedAt } = await projectConnectors(session.cwd, url.searchParams.has('fresh'));
    return { connectors: connectors.map((c) => ({ ...c, security: connectorNote(c) })), checkedAt, lastUsed: session.lastConnector, signIns: signInsFor(session.cwd) };
  }],
  ['GET', /^\/api\/sessions\/([\w-]+)\/connectors\/available$/, async (_req, _url, [id]) => {
    const session = findSession(id);
    const { connectors } = await projectConnectors(session.cwd);
    return { catalog: catalogConnectors(session.cwd, connectors), already: catalogAlreadyThere(connectors) };
  }],
  // How a server gets its access, before adding it: see mcpProbe.ts.
  ['POST', /^\/api\/sessions\/([\w-]+)\/connectors\/probe$/, async (req, _url, [id]) => {
    findSession(id);
    const server = configFrom((await readJson(req)).server);
    if (!server) throw new HttpError(400, 'Give a server URL or the command that starts it');
    return { auth: await probeConnector(server) };
  }],
  // Where to get a token for a connector that needs one.
  ['GET', /^\/api\/sessions\/([\w-]+)\/connectors\/token$/, async (_req, url, [id]) => {
    const server = serverConfig(findSession(id).cwd, url.searchParams.get('name') ?? '');
    if (!server || server.type === 'stdio') throw new HttpError(400, "This connector can't take a token from here");
    return { help: await tokenHelp(server.url) };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/connectors$/, async (req, _url, [id]) => {
    const session = findSession(id);
    const body = await readJson(req);
    try {
      if (body.action === 'signin') {
        signIn(session.cwd, String(body.name ?? ''), () => connectorsChanged(session));
        broadcast();
        return { ok: true };
      }
      if (body.action === 'toggle') {
        setConnectorEnabled(session.cwd, String(body.name ?? ''), body.on === true);
        connectorsChanged(session);
        return { ok: true };
      }
      // From the token diet: the connectors nobody called, at once.
      if (body.action === 'toggle-many') {
        const known = new Set((await projectConnectors(session.cwd)).connectors.map((c) => c.name));
        const names = (Array.isArray(body.names) ? body.names : []).map(String).filter((n: string) => known.has(n));
        if (!names.length) throw new Error('None of these connectors is known here');
        setConnectorsEnabled(session.cwd, names, body.on === true);
        connectorsChanged(session);
        return { ok: true };
      }
      if (body.action === 'add') {
        const server = configFrom(body.server);
        if (!server) throw new Error('Give a server URL or the command that starts it');
        const token = server.type === 'stdio' ? null : await tokenFrom(server, body);
        const added: McpServerConfig = token && server.type !== 'stdio' ? { ...server, headers: { ...server.headers, Authorization: `Bearer ${token}` } } : server;
        addConnector(session.cwd, String(body.name ?? '').trim(), added, body.scope === 'all' ? 'all' : 'project');
        connectorsChanged(session);
        return { ok: true };
      }
      if (body.action === 'token') {
        const name = String(body.name ?? '');
        const server = serverConfig(session.cwd, name);
        if (!server || server.type === 'stdio') throw new Error(`${name} can't take a token from here`);
        const token = await tokenFrom(server, body);
        if (!token) throw new Error('Paste a token');
        setConnectorToken(session.cwd, name, token);
        projectConnectors(session.cwd, true).catch(() => {});
        connectorsChanged(session);
        return { ok: true };
      }
      if (body.action === 'remove') {
        removeConnector(session.cwd, String(body.name ?? ''));
        connectorsChanged(session);
        return { ok: true };
      }
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    throw new HttpError(400, 'Unknown action');
  }],
  ['GET', /^\/api\/sessions\/([\w-]+)\/inspect$/, async (_req, _url, [id]) => {
    const session = findSession(id);
    return {
      usage: session.usage,
      plan: session.plan,
      turns: session.turns,
      blocks: session.blocks,
      git: await gitSummary(session.cwd),
      allowRules: projectAllowRules(session.cwd),
    };
  }],
  ['GET', /^\/api\/sessions\/([\w-]+)\/changes$/, async (_req, _url, [id]) => {
    const { project, copy } = copyOf(id);
    return copyChanges(project.path, copy);
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/merge$/, async (_req, _url, [id]) => {
    const { session, project, copy } = copyOf(id);
    if (isBusy(session)) throw new HttpError(409, 'Claude is still working in this copy. Merge once it is done.');
    try {
      await mergeCopy(project.path, copy, session.name);
    } catch (err) {
      if (err instanceof MergeConflictError) return { ok: false, conflict: err.message };
      throw new HttpError(400, (err as Error).message);
    }
    session.dispose();
    sessions.delete(session.id);
    await removeCopy(project.path, copy).catch(() => {});
    broadcast();
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/discard$/, async (_req, _url, [id]) => {
    const { session, project, copy } = copyOf(id);
    session.dispose();
    sessions.delete(session.id);
    await removeCopy(project.path, copy);
    broadcast();
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/resolve$/, (_req, _url, [id]) => {
    const { session, copy } = copyOf(id);
    if (session.status !== 'running' || isBusy(session)) throw new HttpError(409, 'Wait until Claude is idle in this copy');
    session.typeLine(resolvePrompt(copy));
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/queue$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    // One line: Claude Code would submit at the first line break.
    const text = typeof body.text === 'string' ? body.text.replace(/\s*\n\s*/g, ' ').trim() : '';
    if (!text) throw new HttpError(400, 'Expected { text }');
    findSession(id).enqueue(text);
    return { ok: true };
  }],
  ['GET', /^\/api\/sessions\/([\w-]+)\/issues$/, (_req, _url, [id]) => openIssues(findSession(id).cwd)],
  ['POST', /^\/api\/sessions\/([\w-]+)\/issues\/(\d+)\/close$/, async (_req, _url, [id, n]) => {
    const error = await dropIssue(findSession(id).cwd, Number(n), 'close');
    if (error) throw new HttpError(502, error);
    return { ok: true };
  }],
  ['DELETE', /^\/api\/sessions\/([\w-]+)\/issues\/(\d+)$/, async (_req, _url, [id, n]) => {
    const error = await dropIssue(findSession(id).cwd, Number(n), 'delete');
    if (error) throw new HttpError(502, error);
    return { ok: true };
  }],
  ['PUT', /^\/api\/sessions\/([\w-]+)\/queue$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    if (!Array.isArray(body.ids)) throw new HttpError(400, 'Expected { ids }');
    findSession(id).reorderQueue(body.ids.map(String));
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/plan$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    const lots = Array.isArray(body.lots) ? body.lots.map((l: unknown) => String(l).trim()).filter(Boolean) : [];
    if (!lots.length) throw new HttpError(400, 'Expected { lots }');
    // Clearing between lots relies on each lot being committed.
    const clear = body.between === 'clear';
    const options = { clear, commit: clear || body.commit !== false };
    if (!findSession(id).answerPlan(lots, options)) throw new HttpError(409, 'The plan was already answered');
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/run$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    if (typeof body.command !== 'string') throw new HttpError(400, 'Expected { command }');
    const refused = findSession(id).runCommand(body.command);
    if (refused) throw new HttpError(409, refused);
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/pause$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    if (typeof body.on !== 'boolean') throw new HttpError(400, 'Expected { on }');
    const refused = findSession(id).setPauseAfterLot(body.on);
    if (refused) throw new HttpError(409, refused);
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/queue\/send$/, (_req, _url, [id]) => {
    if (!findSession(id).sendNextNow()) throw new HttpError(409, 'Claude is busy');
    return { ok: true };
  }],
  ['DELETE', /^\/api\/sessions\/([\w-]+)\/queue\/([\w-]+)$/, (_req, _url, [id, queuedId]) => {
    findSession(id).dequeue(queuedId);
    return { ok: true };
  }],
  ['DELETE', /^\/api\/sessions\/([\w-]+)\/allow-rules$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    if (typeof body.rule !== 'string') throw new HttpError(400, 'Expected { rule }');
    try {
      removeAllowRule(findSession(id).cwd, body.rule);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    return { ok: true };
  }],
  ['POST', /^\/api\/sessions\/([\w-]+)\/config-risks\/fix$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    const cwd = findSession(id).cwd;
    const risk = [...configRisks(cwd), ...repoScanner.get(cwd)].find((r) => r.id === body.id);
    if (!risk?.fix) throw new HttpError(404, 'Nothing to fix here');
    try {
      if (risk.fix === 'deny-env') denyEnvReads(cwd);
      else if (risk.fix === 'ignore-env' || risk.fix === 'github-secret-scanning') {
        if (risk.fix === 'ignore-env') await ignoreEnvFiles(cwd, risk.files ?? []);
        else await enableGitHubSecretScanning(cwd);
        repoScanner.rescan(cwd);
      } else if (risk.rule) removeAllowRule(cwd, risk.rule);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    broadcast();
    return { ok: true };
  }],
  ['DELETE', /^\/api\/sessions\/([\w-]+)$/, (_req, _url, [id]) => {
    closeSession(findSession(id));
    broadcast();
    return { ok: true };
  }],

  ['POST', /^\/api\/sessions\/([\w-]+)\/permission$/, async (req, _url, [id]) => {
    const body = await readJson(req);
    if (typeof body.id !== 'string' || typeof body.allow !== 'boolean') throw new HttpError(400, 'Expected { id, allow, always? }');
    if (!findSession(id).answerPermission(body.id, body.allow, body.always === true)) throw new HttpError(409, 'Already answered');
    countAnswer('computer');
    return { ok: true };
  }],

  ['GET', /^\/api\/projects\/([\w-]+)\/token-diet$/, async (_req, _url, [id]) => {
    const project = projects.get(id);
    if (!project) throw new HttpError(404, 'Project not found');
    const { connectors } = await projectConnectors(project.path).catch(() => ({ connectors: [] as Connector[] }));
    return projectDiet(project.path, connectors.filter((c) => c.state === 'connected').map((c) => ({ name: c.name, label: c.label, prefix: c.toolPrefix })));
  }],

  ['GET', /^\/api\/usage$/, async () => ({
    days: USAGE_DAYS,
    projects: await Promise.all(projects.list().map(async (p) => ({ id: p.id, name: p.name, rows: await projectUsage(p.path).catch(() => []) }))),
  })],

  ['GET', /^\/api\/suggestions$/, () => claudeProjectSuggestions()],
  ['GET', /^\/api\/folders$/, (_req, url) => {
    const path = url.searchParams.get('path');
    try {
      return listFolder(path === null ? homeFolder() : path || null);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }],
];

/** The session a hook or the status line relay reports for, checked against its token. */
function reportingSession(req: http.IncomingMessage): Session | null {
  const session = sessions.get(String(req.headers['x-orchia-session'] ?? ''));
  const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  return session && sameSecret(token, session.token) ? session : null;
}

/**
 * Called by Claude Code's HTTP hooks. Answers 204, which changes nothing, except
 * for permission requests: those stay open until the user allows or denies them
 * from Orchia, or answers in the terminal (then 204 too).
 */
async function handleHook(req: http.IncomingMessage, res: http.ServerResponse) {
  const session = reportingSession(req);
  if (!session) return sendJson(res, 403, { error: 'Forbidden' });
  const payload = await readJson(req);
  session.trackClaudeSession(payload?.session_id);
  session.trackHook(payload);
  watchModel(payload, (model) => session.trackModel(model));
  watchTitle(payload, (title) => session.trackTitle(title));
  const update = activityFromHook(payload);
  if (update) session.applyActivity(update);
  watchSecrets(session, payload);

  if (payload?.hook_event_name === 'PermissionRequest' && payload.tool_name === 'ExitPlanMode') return holdPlan(session, payload, res);
  if (payload?.hook_event_name === 'PreToolUse' && (payload.tool_name === 'Bash' || payload.tool_name === 'PowerShell')) {
    return guardShell(session, payload, res);
  }
  const ask = payload?.hook_event_name === 'PermissionRequest' ? permissionAsk(payload, session.cwd) : null;
  if (!ask || session.status !== 'running') return res.writeHead(204).end();
  let timer: NodeJS.Timeout;
  const always = suggestedRules(payload);
  const id = session.holdPermission(ask, always, payload, (allow, saveRules) => {
    clearTimeout(timer);
    if (res.writableEnded || res.destroyed) return;
    if (allow === null) res.writeHead(204).end();
    else sendJson(res, 200, permissionDecision(allow, saveRules ? always : []));
  });
  // Give up shortly before Claude Code does, so it gets a clean answer.
  timer = setTimeout(() => session.releasePermissions((p) => p.id === id), (PERMISSION_WAIT_S - 5) * 1000);
  // Claude Code drops the request once its own prompt is answered.
  res.on('close', () => session.releasePermissions((p) => p.id === id));
}

/** A secret in the prompt or in a tool call reached the model: show it in "Needs you". */
function watchSecrets(session: Session, payload: any) {
  const sightings = secretsInHook(payload);
  if (!sightings.length) return;
  const ask = payload.hook_event_name === 'PostToolUse' ? permissionAsk(payload, session.cwd) : null;
  const where = ask ? `${ask.verb} ${ask.target}`.slice(0, 200) : null;
  if (secrets.record(sightings, { projectId: session.projectId, sessionId: session.id, sessionName: session.name, where })) broadcast();
}

/**
 * A shell command Claude is about to run. Refused, with the reason for Claude: printing a
 * `.env` file when the project blocks .env reads (the Read deny rules can't see `cat`), or a
 * git commit or push that would add a secret, which also raises the alert.
 */
async function guardShell(session: Session, payload: any, res: http.ServerResponse) {
  const deny = (reason: string) =>
    sendJson(res, 200, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  const envFile = printedEnvFile(payload.tool_input?.command);
  if (envFile && envReadsBlocked(session.cwd)) {
    return deny(
      `Orchia blocks reading ${envFile}: this project keeps .env files away from the model. ` +
        `To see which variables exist, read the .env.example if there is one. To run something that needs them, load the file without printing it (dotenv, or source it). ` +
        `If you need a value, ask the user.`,
    );
  }
  const blocked = await secretsInGitCommand(payload.tool_input?.command, session.cwd);
  if (!blocked) return res.writeHead(204).end();
  const files = [...new Set(blocked.secrets.map((s) => s.file))].join(', ');
  const where = `${blocked.action === 'push' ? 'a push' : 'a commit'} of ${files}`;
  const sightings = blocked.secrets.map((s) => ({ hit: s.hit, source: 'commit' as const }));
  secrets.record(sightings, { projectId: session.projectId, sessionId: session.id, sessionName: session.name, where });
  broadcast();
  deny(blockedReason(blocked));
}

/**
 * A plan to review that splits into lots stays open for "Split into Up next": the answer
 * approves it with lot 1 as the whole task (the other lots go to Up next). Approving or
 * rejecting it in the terminal instead closes the request, and Orchia lets go.
 */
function holdPlan(session: Session, payload: any, res: http.ServerResponse) {
  const plan = payload.tool_input?.plan;
  const lots = splitPlan(plan);
  if (!lots || session.status !== 'running') return res.writeHead(204).end();
  let timer: NodeJS.Timeout;
  const id = session.holdPlan(lots, (chosen, options) => {
    clearTimeout(timer);
    if (res.writableEnded || res.destroyed) return;
    if (!chosen) return res.writeHead(204).end();
    sendJson(res, 200, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedInput: { ...payload.tool_input, plan: firstLotPlan(plan, chosen, options) } },
      },
    });
  });
  timer = setTimeout(() => session.releasePlan(id), (PERMISSION_WAIT_S - 5) * 1000);
  res.on('close', () => session.releasePlan(id));
}

/** Called by statusline.mjs each time Claude Code refreshes its status line. */
async function handleStatusLine(req: http.IncomingMessage, res: http.ServerResponse) {
  const session = reportingSession(req);
  if (!session) return sendJson(res, 403, { error: 'Forbidden' });
  const payload = await readJson(req);
  session.trackStatusLine(payload);
  res.writeHead(204).end();
  // The status line refreshes often; only tell clients when the numbers move.
  const next = limitsFromStatusLine(payload);
  if (next && JSON.stringify(next) !== JSON.stringify(limits)) {
    limits = next;
    broadcast();
  }
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (url.pathname === '/api/hook' && req.method === 'POST') return handleHook(req, res);
  if (url.pathname === '/api/statusline' && req.method === 'POST') return handleStatusLine(req, res);
  const icon = req.method === 'GET' ? url.pathname.match(/^\/api\/projects\/([\w-]+)\/icon$/) : null;
  if (icon) return serveProjectIcon(res, url, icon[1]);
  for (const [method, pattern, handler] of routes) {
    const match = url.pathname.match(pattern);
    if (match && req.method === method) return sendJson(res, 200, await handler(req, url, match.slice(1)));
  }
  throw new HttpError(404, 'Not found');
}

const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/** A project's own icon. Locked down so an SVG opened on its own cannot run scripts on Orchia's origin. */
function serveProjectIcon(res: http.ServerResponse, url: URL, id: string) {
  const project = projects.get(id);
  if (!project) throw new HttpError(404, 'No such project');
  // `c` previews one candidate in the picker; it must be one Orchia found, never any path.
  const pick = url.searchParams.get('c');
  const found = pick ? iconCandidates(project.path).find((c) => c.id === pick) : projectIcon(project.path, project.iconChoice);
  if (!found) throw new HttpError(404, 'No icon');
  res.writeHead(200, {
    'content-type': found.mime,
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=86400',
  });
  if (found.data) return res.end(found.data);
  createReadStream(found.file!).on('error', () => res.destroy()).pipe(res);
}

function serveStatic(res: http.ServerResponse, path: string) {
  let file = normalize(join(STATIC_DIR, path));
  if (!file.startsWith(STATIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(STATIC_DIR, 'index.html');
  if (!existsSync(file)) return sendJson(res, 404, { error: 'UI not built. Run `npm run dev` or `npm start`.' });
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
  if (!isTrusted(req)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    await handleApi(req, res, url);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 400;
    sendJson(res, status, { error: (err as Error).message });
  }
});

// ---- WebSockets ---------------------------------------------------------------
// /api/events: server -> client {t:'state', projects, sessions}.
// /api/sessions/:id/stream:
//   client -> server {t:'in', d} keystrokes, {t:'resize', cols, rows}
//   server -> client {t:'snapshot', cols, rows, d} current screen on connect,
//                    {t:'out', d} output, {t:'reset'} before a restarted process.

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (!isTrusted(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  if (path === '/api/events') return wss.handleUpgrade(req, socket, head, attachEvents);

  const match = path.match(/^\/api\/sessions\/([\w-]+)\/stream$/);
  const session = match ? sessions.get(match[1]) : undefined;
  if (!session) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => attachStream(ws, session));
});

function attachEvents(ws: WebSocket) {
  eventClients.add(ws);
  ws.send(JSON.stringify(state()));
  ws.on('close', () => eventClients.delete(ws));
}

function attachStream(ws: WebSocket, session: Session) {
  const send = (msg: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

  const snap = session.snapshot();
  send({ t: 'snapshot', cols: snap.cols, rows: snap.rows, d: snap.data });

  const onData = (d: string) => send({ t: 'out', d });
  const onReset = () => send({ t: 'reset' });
  session.on('data', onData);
  session.on('reset', onReset);

  // With the session open in two windows, the PTY has one size: the window typed in
  // takes it back, or Claude draws past its edges (input box below the bottom).
  let size: { cols: number; rows: number } | null = null;
  ws.on('message', (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.t === 'in' && typeof msg.d === 'string') {
      if (size) session.resize(size.cols, size.rows);
      session.write(msg.d);
    }
    if (msg.t === 'resize') {
      size = { cols: Math.floor(msg.cols), rows: Math.floor(msg.rows) };
      session.resize(size.cols, size.rows);
    }
  });

  ws.on('close', () => {
    session.off('data', onData);
    session.off('reset', onReset);
  });
}

function shutdown() {
  // Save before killing: dying processes would otherwise be recorded as exited.
  sessionStore.save(() => [...sessions.values()].map((s) => s.record()));
  sessionStore.flush();
  for (const session of sessions.values()) session.dispose();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(
    `\nPort ${PORT} is already in use: another Orchia server is probably still running.\n` +
      `Stop it (close its terminal or press Ctrl+C there), then run npm start again.\n` +
      `To find it: netstat -ano | findstr :${PORT}\n`,
  );
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Orchia server on http://${HOST}:${PORT}`);
});
