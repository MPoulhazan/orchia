import { useEffect, useState } from 'react';
import { Monitor, Moon, Sun, X } from 'lucide-react';
import { api, type AnswerCounts, type CloudStatus, type CopyMode, type PermissionMode, type Project, type RegistrarInfo, type Settings } from './api';
import { EFFORTS, MODELS } from './ModelPicker';
import type { ThemePref } from './theme';
import { HELP, permissionHelp } from './help';
import type { NotifyState } from './notifications';
import { useSmoothScroll, type SmoothScrollPref } from './smoothScroll';
import { useProjectIcons } from './ProjectIcon';

const PERMISSION_MODES: { value: PermissionMode | null; label: string; description: string }[] = (
  [null, 'manual', 'acceptEdits', 'plan', 'auto'] as const
).map((value) => {
  const help = permissionHelp(value);
  return { value, label: help.label, description: help.text };
});

const COPY_MODES: { value: CopyMode; label: string; description: string }[] = [
  { value: 'ask', label: 'Ask', description: 'When another session is already working in this folder, a new session asks whether to work in its own copy.' },
  { value: 'copy', label: 'Own copy', description: 'Every new session works in its own copy of the repository. You review and merge its changes from its Changes tab.' },
  { value: 'same', label: 'Same folder', description: 'New sessions always work in the project folder, even when another session is busy there.' },
];

const THEMES: [ThemePref, typeof Monitor, string][] = [
  ['system', Monitor, 'System'],
  ['light', Sun, 'Light'],
  ['dark', Moon, 'Dark'],
];

const ON_OFF: { value: 'on' | 'off'; label: string }[] = [
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

const SMOOTH_SCROLL:{ value: SmoothScrollPref; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

/** App-wide settings: defaults for new sessions (kept by the server), notifications, theme and scrolling (kept in this browser). */
export function SettingsDialog(props: {
  settings: Settings;
  cloud: CloudStatus;
  answerCounts: AnswerCounts;
  /** The project shown when Settings opened, for its own settings. */
  project: Project | null;
  themePref: ThemePref;
  onSetTheme: (pref: ThemePref) => void;
  notify: NotifyState;
  onToggleNotify: () => void;
  onClose: () => void;
}) {
  const { settings } = props;
  const [error, setError] = useState('');
  const smoothScroll = useSmoothScroll();
  const projectIcons = useProjectIcons();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Saved at once; the new state comes back through the events socket.
  async function change(patch: Partial<Settings>) {
    setError('');
    try {
      await api.updateSettings(patch);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const mode = PERMISSION_MODES.find((m) => m.value === settings.permissionMode) ?? PERMISSION_MODES[0];

  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="settings" role="dialog" aria-label="Settings">
        <header className="settings-head">
          <h2>Settings</h2>
          <button className="icon-btn" title="Close (Esc)" onClick={props.onClose}>
            <X size={15} />
          </button>
        </header>

        <div className="settings-body">
          <section className="settings-section">
            <h3>New sessions</h3>
            <p className="settings-note">Applies to sessions you start from now on. Running sessions keep what they have.</p>

            <Field label="Model" description="Model new sessions start with. You can still change it per session.">
              <Options items={MODELS} value={settings.model} onChange={(model) => change({ model })} />
            </Field>
            <Field label="Effort" description={HELP.effort.text}>
              <Options items={EFFORTS} value={settings.effort} onChange={(effort) => change({ effort })} />
            </Field>
            <Field label="Permissions" description={mode.description}>
              <Options items={PERMISSION_MODES} value={settings.permissionMode} onChange={(permissionMode) => change({ permissionMode })} />
            </Field>
            {error && <p className="model-error">{error}</p>}
          </section>

          <section className="settings-section">
            <h3>Up next</h3>
            <Field
              label="Compact between tasks"
              description="Before sending the next queued prompt, Orchia types /compact when the conversation fills more than 60% of the context, so Claude Code doesn't compact in the middle of a task."
            >
              <Options
                items={ON_OFF}
                value={settings.compactBetweenTasks ? 'on' : 'off'}
                onChange={(v) => change({ compactBetweenTasks: v === 'on' })}
              />
            </Field>
          </section>

          <section className="settings-section">
            <h3>Scheduled</h3>
            <Field
              label="Run on their own"
              description="A scheduled prompt you mark “Run on its own” goes to Up next by itself when it comes due, in the project's newest session or a new one, with the permissions above. Orchia has to be open then; one that came due while it was closed is never run late. Off: Orchia only reminds you."
            >
              <Options items={ON_OFF} value={settings.scheduledRun ? 'on' : 'off'} onChange={(v) => change({ scheduledRun: v === 'on' })} />
            </Field>
          </section>

          <section className="settings-section">
            <h3>Claude app</h3>
            <Field
              label="Remote Control for new sessions"
              description="Starts new sessions with Claude Code's Remote Control, so you can read them, type in them and answer their requests from the Claude app on your phone or claude.ai/code. Each session also has a phone button in its header to turn it on or off. The conversation then goes through Anthropic's servers, which already run the model; it never goes through Orchia Cloud. The first time, Claude Code asks in the terminal to enable it. Needs a claude.ai sign-in (Pro, Max, Team or Enterprise); turn on “Require trusted devices” in the Claude app to need Face ID, Touch ID or a passkey."
            >
              <Options items={ON_OFF} value={settings.remoteControl ? 'on' : 'off'} onChange={(v) => change({ remoteControl: v === 'on' })} />
            </Field>
          </section>

          <section className="settings-section">
            <h3>Connectors</h3>
            <Field
              label="Restart by itself"
              description="Connectors load when a session starts. After you add, remove, turn on or sign in to one, Orchia restarts the project's sessions as soon as Claude is free. The conversation is kept."
            >
              <Options
                items={ON_OFF}
                value={settings.restartAfterConnectorChange ? 'on' : 'off'}
                onChange={(v) => change({ restartAfterConnectorChange: v === 'on' })}
              />
            </Field>
          </section>

          {props.project && (
            <section className="settings-section">
              <h3>{props.project.name}</h3>
              <Field label="New sessions" description={(COPY_MODES.find((m) => m.value === (props.project!.copyMode ?? 'ask')) ?? COPY_MODES[0]).description}>
                <Options
                  items={COPY_MODES}
                  value={props.project.copyMode ?? 'ask'}
                  onChange={(copyMode) => api.setCopyMode(props.project!.id, copyMode).catch((err) => setError((err as Error).message))}
                />
              </Field>
              <Field
                label="Evidence on pull requests"
                description="Keeps one comment up to date on the open pull request of this project's sessions, posted with your gh login: a short conversation ID, the model, the estimated cost and how many requests you approved per tool. Never a prompt, a command, a file or terminal output. Anyone who can read the pull request can read the comment."
              >
                <Options
                  items={ON_OFF}
                  value={props.project.prEvidence ? 'on' : 'off'}
                  onChange={(v) => api.setPrEvidence(props.project!.id, v === 'on').catch((err) => setError((err as Error).message))}
                />
              </Field>
            </section>
          )}

          <CloudSection cloud={props.cloud} answerCounts={props.answerCounts} settings={settings} onChange={change} />

          <section className="settings-section">
            <h3>This browser</h3>
            <Field
              label="Notifications"
              description={
                props.notify === 'blocked'
                  ? 'Blocked in the browser settings. Allow notifications for this site to turn them on.'
                  : 'Desktop notification when a session needs you or finishes while Orchia is in the background.'
              }
            >
              <div className="option-row">
                <button className="option" aria-pressed={props.notify === 'on'} disabled={props.notify === 'blocked'} onClick={props.onToggleNotify}>
                  {props.notify === 'on' ? 'On' : 'Off'}
                </button>
              </div>
            </Field>
            <Field label="Theme" description="System follows your computer's light or dark setting.">
              <div className="option-row">
                {THEMES.map(([value, Icon, label]) => (
                  <button key={value} className="option option-icon" aria-pressed={props.themePref === value} onClick={() => props.onSetTheme(value)}>
                    <Icon size={13} />
                    {label}
                  </button>
                ))}
              </div>
            </Field>
            <Field
              label="Project icons"
              description="Shows each project's own icon or logo, found in its folder, in the sidebar, the session bar and the browser tab. A project without one gets its initial."
            >
              <Options items={ON_OFF} value={projectIcons.on ? 'on' : 'off'} onChange={(v) => projectIcons.set(v === 'on')} />
            </Field>
            <Field label="Smooth scrolling" description="Animates scrolling in terminals and panels. System follows your computer's reduce-motion setting.">
              <Options items={SMOOTH_SCROLL} value={smoothScroll.pref} onChange={smoothScroll.setPref} />
            </Field>
          </section>
        </div>
      </div>
    </div>
  );
}

function Field(props: { label: string; description: string; children: React.ReactNode }) {
  return (
    <div className="settings-field">
      <div className="settings-label">{props.label}</div>
      <div>
        {props.children}
        <p className="settings-desc">{props.description}</p>
      </div>
    </div>
  );
}

function Options<T extends string | null>(props: { items: { value: T; label: string }[]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="option-row">
      {props.items.map((item) => (
        <button key={item.label} className="option" aria-pressed={props.value === item.value} onClick={() => props.onChange(item.value)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** Optional pairing with an Orchia Cloud account. Says exactly what leaves this machine before it does. */
function CloudSection(props: { cloud: CloudStatus; answerCounts: AnswerCounts; settings: Settings; onChange: (patch: Partial<Settings>) => void }) {
  const { cloud, settings } = props;
  const paired = cloud.state === 'connected' || cloud.state === 'connecting';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const host = cloud.url.replace(/^https?:\/\//, '');

  return (
    <section className="settings-section">
      <h3>Orchia Cloud</h3>
      <p className="settings-note">
        Optional. Pairs this computer with your account on {host || 'Orchia Cloud'}. Off unless you turn it on.
      </p>
      <Field
        label="Connection"
        description={
          cloud.state === 'off'
            ? cloud.note ?? 'Orchia opens a connection to the cloud. The cloud never connects to this computer.'
            : cloud.state === 'pairing'
              ? 'Check that the browser shows the same code, then approve it there.'
              : cloud.state === 'connected'
                ? `Paired as "${cloud.name}". Unpair here or from Devices on ${host}.`
                : `Paired as "${cloud.name}". Reaching ${host}…`
        }
      >
        <div className="option-row">
          {cloud.state === 'off' && (
            <button className="option" disabled={busy} onClick={() => run(api.pairCloud)}>
              Connect to Orchia Cloud
            </button>
          )}
          {cloud.state === 'pairing' && (
            <>
              <span className="cloud-code">{cloud.userCode}</span>
              <a className="option" href={cloud.verifyUrl} target="_blank" rel="noreferrer">
                Open {host}
              </a>
              <button className="option" disabled={busy} onClick={() => run(api.cancelCloudPairing)}>
                Cancel
              </button>
            </>
          )}
          {(cloud.state === 'connected' || cloud.state === 'connecting') && (
            <>
              <span className={`cloud-dot${cloud.state === 'connected' ? ' on' : ''}`} aria-hidden />
              <span className="cloud-state">{cloud.state === 'connected' ? 'Connected' : 'Connecting'}</span>
              <button className="option" disabled={busy} onClick={() => run(api.disconnectCloud)}>
                Disconnect
              </button>
            </>
          )}
        </div>
        {error && <p className="model-error">{error}</p>}
      </Field>
      {paired && (
        <Field
          label="Needs you on your phone"
          description="Shows the sessions that need you on Orchia Cloud, with a notification. Nothing is answered through Orchia Cloud: for a session with Remote Control on (Phone button), it links to the session in the Claude app, where you answer requests and questions, or type."
        >
          <Options items={ON_OFF} value={settings.remoteNeeds ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteNeeds: v === 'on' })} />
        </Field>
      )}
      {paired && (
        <Field
          label="Security alerts in Orchia Cloud"
          description="Lists this computer's open security issues on Orchia Cloud's Security page, next to your other computers': known CVEs in your connectors, secrets that reached the model, risky permission settings, with a notification for a new high or critical one. A secret's value is never sent. From there you can apply a fix that only takes a permission away from Claude: block reads of .env files, or remove an allow rule for every shell command."
        >
          <Options items={ON_OFF} value={settings.remoteSecurity ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteSecurity: v === 'on' })} />
        </Field>
      )}
      {paired && (
        <Field
          label="Sessions on Orchia Cloud"
          description="Lists the sessions running on this computer on Orchia Cloud's Devices page, next to your other computers', with how each lot of a run ended. From there you can ask to pause a run after the lot under way, which never stops Claude. Nothing can be typed from there. With Remote Control on, the session's claude.ai link goes too, so the phone can open it in the Claude app; the link only works once signed in to your Claude account."
        >
          <Options items={ON_OFF} value={settings.remoteSessions ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteSessions: v === 'on' })} />
        </Field>
      )}
      {paired && settings.remoteSessions && (
        <Field
          label="Run next lot from Orchia Cloud"
          description="When Up next is on hold because a turn stopped or a lot said it was blocked, adds a button on the Devices page that runs what's next. Orchia Cloud only sends the item's ID, so it can only start a prompt already written on this computer, and only if it is still first in line and the session is free. Permission requests still ask as usual."
        >
          <Options items={ON_OFF} value={settings.remoteRunNext ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteRunNext: v === 'on' })} />
        </Field>
      )}
      {paired && settings.remoteSessions && (
        <Field
          label="Turn activity on Orchia Cloud"
          description="Adds each turn's steps in short to its live card: Read 6 → Edit 3 → npm test ✗ → Edit 1 → npm test ✓. Files read, searched or edited are only counted, never named; a connector shows its server's name; a shell command shows its text, masked and cut like a permission request. The Claude app shows the full conversation through Remote Control; this is the summary."
        >
          <Options items={ON_OFF} value={settings.remoteTrail ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteTrail: v === 'on' })} />
        </Field>
      )}
      {paired && settings.remoteSessions && (
        <Field
          label="Start runs from Orchia Cloud"
          description="When a session has lots ready and not started (a plan split into lots waiting for approval, or Run as a sequence on Claude's last answer), adds a Start button on the Runs page. Orchia Cloud only sends the run's ID, so it starts the lots exactly as Orchia split them here, each one committed, and only while they are still on offer and the session is free. Editing the lots or choosing Clear between lots stays on this computer. Permission requests still ask as usual."
        >
          <Options items={ON_OFF} value={settings.remoteStartRuns ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteStartRuns: v === 'on' })} />
        </Field>
      )}
      {paired && (
        <Field
          label="Token use on Orchia Cloud"
          description="Shows on Orchia Cloud's Usage page how many tokens each project used over the last 30 days, by day and model, with the estimated cost at API list price, your plan's 5-hour and weekly limits, and what the token diet found. Counted on this computer from Claude Code's transcripts; a prompt's text is never sent."
        >
          <Options items={ON_OFF} value={settings.remoteUsage ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteUsage: v === 'on' })} />
        </Field>
      )}
      {paired && settings.remoteUsage && (
        <Field
          label="Optimize from Orchia Cloud"
          description="Adds a button on the Usage page that turns off a project's connectors that no session called, as the token diet card does here, and one that undoes it. Orchia Cloud only sends the project's name: this computer works out the list again before changing anything, and nothing else can be changed from there."
        >
          <Options items={ON_OFF} value={settings.remoteDietActions ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteDietActions: v === 'on' })} />
        </Field>
      )}
      {paired && (
        <Field
          label="Stack on Orchia Cloud"
          description="Shows on Orchia Cloud's Stack page what each project runs on: hosting, database, domain, email, payments, AI, CI. Claude maps it in a session named Stack discovery, which reads the repo (only the names of the variables in .env.example, never a .env file) and the Vercel or Supabase connectors when the project has them, read only, then writes .orchia/stack.json. Rescan with Claude on the Stack page starts that session here; nothing else can be started from there."
        >
          <Options items={ON_OFF} value={settings.remoteStack ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteStack: v === 'on' })} />
        </Field>
      )}
      {paired && settings.remoteStack && (
        <Field
          label="Fix with Claude from Orchia Cloud"
          description="Adds Fix with Claude on the Stack risks the code fixes: row level security, a dangling CNAME, DMARC, SPF, CAA, CSP and other headers, a vulnerable dependency, an oversized server. Orchia Cloud only sends the risk's facts (what was found, where, by which check); this computer writes the lot from its own instructions and runs it in the project, as a run of one lot, committed, that Runs follows. Claude never changes a live service from there: what only a provider's dashboard can change comes back as steps to do. Writes at a provider (auto-renew, a Supabase project kept awake) need a separate token for writes below."
        >
          <Options items={ON_OFF} value={settings.remoteStackFix ? 'on' : 'off'} onChange={(v) => props.onChange({ remoteStackFix: v === 'on' })} />
        </Field>
      )}
      {paired && settings.remoteStack && <RegistrarsField />}
      {paired && settings.remoteStack && <ProvidersField />}
      <Field
        label="What is sent"
        description={
          settings.remoteNeeds || settings.remoteSecurity || settings.remoteSessions || settings.remoteUsage || settings.remoteStack
            ? "Your code and terminal output never leave this computer. Neither do your prompts, apart from a session's name, which can be the start of its first prompt."
            : 'Your code, prompts, terminal output, file and project names never leave this computer.'
        }
      >
        <ul className="cloud-sent">
          <li>This computer's name ("{cloud.state === 'off' || cloud.state === 'pairing' ? 'its hostname' : cloud.name}")</li>
          <li>Orchia's version and your operating system</li>
          <li>When this computer is online</li>
          {settings.remoteNeeds && (
            <>
              <li>For each session that needs you: its name and its project's name</li>
              <li>Why it waits, and a permission request's tool and target (the command, file or URL, cut at 300 characters)</li>
              <li>With Remote Control on, the session's claude.ai link (it only opens once signed in to your Claude account)</li>
              <li>The summary of a finished turn you haven't looked at yet</li>
            </>
          )}
          {settings.remoteSecurity && (
            <>
              <li>For each open security issue: its kind, severity, a short description, and the project and session names</li>
              <li>What you decided about it: an accepted risk with your note, or a false positive</li>
              <li>Whether it has a fix the cloud may ask for (Hide from Claude, Remove rule)</li>
              <li>For a secret that reached the model: its kind and first and last characters (ghp_…a41f), never its value</li>
            </>
          )}
          {settings.remoteSessions && (
            <li>For each running session: its name (the title you or Claude gave it, or the start of its first prompt), its project's name, whether it is working, waiting or idle, its lot number, whether Pause after this lot is on, its cost, and when the same check keeps failing, that command cut at 160 characters ("npm test failed 3 times")</li>
          )}
          {settings.remoteSessions && (
            <li>For its live card: the step under way, as in a permission request (the command, file or URL, masked and cut at 160 characters: "Run npm test", "Edit src/app.ts"), how many steps of Claude's plan are done out of how many (never their text), how full the context is, the lines added and removed, and when the turn started</li>
          )}
          {settings.remoteSessions && (
            <li>When a lot of a run ends: its number, whether it said it was done or blocked and why, which checks passed (tests, types, build, lint, push), how many files changed, the short hash of its commit, how long it took, its cost and the summary of Claude's last reply. Never the lot's prompt</li>
          )}
          {settings.remoteSessions && settings.remoteTrail && (
            <li>The steps of each turn in short: how many files were read, searched or edited in a row (never their names), a connector's server name, and each shell command's text, masked and cut at 80 characters, with whether it succeeded</li>
          )}
          {settings.remoteSessions && settings.remoteRunNext && (
            <li>For a session whose Up next is on hold: the next item's ID and why it is on hold, never its text</li>
          )}
          {settings.remoteSessions && settings.remoteStartRuns && (
            <li>For a session with lots ready to start: an ID, whether they come from a plan or an answer, and how many lots, never their text</li>
          )}
          {settings.remoteUsage && (
            <>
              <li>For each project, day and model: its name, the tokens used (input, output, cache reads and writes), the number of conversations and the estimated cost</li>
              <li>Your plan's 5-hour and weekly limits: the share used and when they reset</li>
              <li>For each token diet finding: its project, kind, title and token weight, never a prompt's text</li>
              {settings.remoteDietActions && <li>For connectors turned off from Orchia Cloud: the project's name, how many, and when, so it can be undone</li>}
            </>
          )}
          {settings.remoteStack && (
            <li>For each project Claude mapped: its name, when the map was written, and for each part of its stack its kind, provider, name, the provider's id for it, plan, region and console link, and which parts call which. Never a secret or a variable's value</li>
          )}
          {settings.remoteStack && (
            <li>For each registrar you connect: each domain's name, expiry date, whether it renews on its own and its renewal price, whether it is locked against transfers, DNSSEC, its nameservers, and the last check's time and error. Never the API keys</li>
          )}
          {settings.remoteStack && (
            <li>For each provider you connect: its quotas (used, limit, when they reset), plan and renewal date, server status and CPU, disk and RAM when an SSH user is given, a Supabase project's status, size and security advisor findings, a repo's last CI result and open Dependabot alerts with Claude's exposure verdict, when the gh token expires, Vercel's production deploys of the last week (time, state, commit and its first line, preview link) and the names and versions of a Supabase project's migrations. Never the API keys</li>
          )}
          {settings.remoteStack && (
            <li>Which writes a token for writes allows (turn on auto-renew, keep a Supabase project awake, restore it), never the token</li>
          )}
        </ul>
      </Field>
    </section>
  );
}

/**
 * Registrars for the Renewals & domains tab of Orchia Cloud (Stack lot 5): read-only API access, the
 * credentials kept on this computer. Saving checks them at once and says what came back.
 */
function RegistrarsField() {
  return (
    <AdapterField
      label="Registrars"
      description="Lets Orchia Cloud's Renewals & domains tab show when each domain expires, whether it renews on its own and for how much, whether it is locked against transfers, DNSSEC and who serves its DNS. Read-only API access: the keys stay on this computer, checked every 12 hours, and only those facts are sent."
      load={api.registrars}
      save={api.setRegistrar}
      remove={api.removeRegistrar}
      refresh={api.refreshRegistrars}
      count={(r) => `${r.domains ?? 0} domain${r.domains === 1 ? '' : 's'}`}
    />
  );
}

/**
 * Providers for the Stack's quotas, renewals and security (Stack lot 6): Vercel, Supabase, Hetzner,
 * Resend with read-only keys kept here, and GitHub through the gh login on this computer.
 */
function ProvidersField() {
  return (
    <AdapterField
      label="Providers"
      description="Lets Orchia Cloud's Stack page show quotas and when they run out (Vercel bandwidth and invocations, Supabase database size, Hetzner disk and RAM, Resend emails), plan renewals, server status and CPU, Supabase security advisors and the risk of a free project pausing, GitHub CI, Dependabot alerts ranked by Claude's exposure verdicts, and when the gh token expires. Read only, checked every hour; the keys stay on this computer and only those facts are sent."
      load={api.providers}
      save={api.setProvider}
      remove={api.removeProvider}
      refresh={api.refreshProviders}
      count={(r) => `${r.count ?? 0} fact${r.count === 1 ? '' : 's'}`}
    />
  );
}

/** Read-only connections to a set of adapters, each with its fields: connect, change, remove, check now. */
function AdapterField(props: {
  label: string;
  description: string;
  load: () => Promise<RegistrarInfo[]>;
  save: (id: string, values: Record<string, string>) => Promise<RegistrarInfo[]>;
  remove: (id: string) => Promise<RegistrarInfo[]>;
  refresh: () => Promise<RegistrarInfo[]>;
  count: (r: RegistrarInfo) => string;
}) {
  const [list, setList] = useState<RegistrarInfo[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    props.load().then(setList).catch((err) => setError((err as Error).message));
  }, []);

  async function run(action: () => Promise<RegistrarInfo[]>) {
    setBusy(true);
    setError('');
    try {
      setList(await action());
      setOpen(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const edit = (r: RegistrarInfo) => {
    setOpen(r.id);
    setValues(Object.fromEntries(r.fields.map((f) => [f.key, f.value])));
  };

  return (
    <Field label={props.label} description={props.description}>
      <div className="registrars">
        {list?.map((r) => (
          <div key={r.id} className="registrar">
            <div className="registrar-head">
              <strong>{r.name}</strong>
              <span className="settings-desc">
                {!r.configured
                  ? 'Not connected'
                  : r.state === 'error'
                    ? `Error: ${r.error}`
                    : r.state === 'connected'
                      ? `${props.count(r)}${r.checkedAt ? `, checked ${new Date(r.checkedAt).toLocaleString()}` : ''}`
                      : 'Checking…'}
              </span>
              {open !== r.id && (
                <button className="option" disabled={busy} onClick={() => edit(r)}>
                  {r.configured ? 'Change' : 'Connect'}
                </button>
              )}
              {open !== r.id && r.configured && (
                <button className="option" disabled={busy} onClick={() => run(() => props.remove(r.id))}>
                  Remove
                </button>
              )}
            </div>
            {open === r.id && (
              <form
                className="registrar-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  run(() => props.save(r.id, values));
                }}
              >
                {r.fields.map((f) => (
                  <label key={f.key} className="registrar-field">
                    <span>{f.label}</span>
                    <input
                      className="conn-name"
                      type={f.secret ? 'password' : 'text'}
                      autoComplete="off"
                      spellCheck={false}
                      value={values[f.key] ?? ''}
                      onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                    />
                    <span className="settings-desc">{f.help}</span>
                  </label>
                ))}
                <div className="option-row">
                  <button className="option" type="submit" disabled={busy}>
                    {busy ? 'Checking…' : 'Save and check'}
                  </button>
                  <button className="option" type="button" disabled={busy} onClick={() => setOpen(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        ))}
        {list?.some((r) => r.configured) && (
          <button className="option" disabled={busy} onClick={() => run(props.refresh)}>
            Check now
          </button>
        )}
        {error && <p className="settings-desc registrar-error">{error}</p>}
      </div>
    </Field>
  );
}
