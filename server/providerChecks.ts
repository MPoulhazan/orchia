import { execFile } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from './secrets.ts';
import type { RemoteStackComponent } from './stackDiscovery.ts';
import type { Fetcher, RegistrarField } from './registrars.ts';

/**
 * Provider checks for Orchia Cloud's Stack (lot 6 of the Stack plan, 2026-12-01): quotas, renewals
 * and security of the services a project runs on, read only, from this computer. Same contract as
 * the registrars: each adapter declares what it can measure, so the cloud shows "no data" for the
 * rest. Keys stay in providers.json here (readable by this user only); GitHub uses the `gh` login
 * already on this computer; Hetzner's disk and RAM, which its API does not expose, are read over
 * SSH with this computer's keys when an SSH user is given.
 *
 * Every result is a ProviderFact: a signal for the cloud, tied to components by the provider and
 * the ids it may be known by (`match`). The cloud projects quotas and sets their level.
 */

export type ProviderCapability =
  | 'plan' | 'renewal' | 'bandwidth' | 'invocations' | 'databaseSize' | 'securityAdvisors' | 'pauseRisk'
  | 'cpu' | 'ram' | 'disk' | 'serverStatus' | 'dependabot' | 'ci' | 'tokenExpiry' | 'emailQuota' | 'cost' | 'deploys' | 'migrations'
  // Stack lot 11: writes at the provider, only with a write token the user gave for them.
  | 'write:keep-awake' | 'write:restore';

export interface ProviderFact {
  provider: string;
  /** The ids the resource may be known by in a stack map (a Supabase ref, a server id or IP, owner/repo). */
  match: string[];
  /** No component matches those ids: put it on the provider's components anyway (an account-wide fact). */
  fallback: boolean;
  key: string;
  type: 'status' | 'quota' | 'expiry' | 'finding' | 'cost' | 'change';
  level: 'ok' | 'info' | 'watch' | 'act';
  data: Record<string, unknown>;
  source: string;
  ttlSeconds: number;
}

export interface ProviderContext {
  /** Every component of every mapped project (stack.json), to know which repos to look at. */
  components: RemoteStackComponent[];
  /** Claude's verdict on each Dependabot alert, by GHSA id, from the stack maps. */
  exposures: Map<string, { exposure: Exposure; why: string }>;
  fetcher: Fetcher;
  run: Runner;
  now: number;
}

export type Runner = (file: string, args: string[]) => Promise<string>;
export type Exposure = 'public' | 'internal' | 'dev' | 'unused';

export interface ProviderAdapter {
  id: string;
  name: string;
  capabilities: ProviderCapability[];
  fields: RegistrarField[];
  check(credentials: Record<string, string>, ctx: ProviderContext): Promise<ProviderFact[]>;
  /** The writes the credentials allow (Stack lot 11): none unless a write token was given. */
  writeCapabilities?(credentials: Record<string, string>): ProviderCapability[];
  /** Does one write; returns the credentials to keep when it changes them (a project kept awake). */
  act?(action: string, target: string, credentials: Record<string, string>, ctx: ProviderContext): Promise<Record<string, string> | void>;
}

const HOUR = 3600;
const TTL = 3 * HOUR; // checked every hour
const DAY_MS = 86_400_000;

const defaultFetch: Fetcher = (url, init) => fetch(url, { headers: init?.headers, signal: AbortSignal.timeout(20_000) });
const defaultRun: Runner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 25_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr || err.message).trim().split('\n')[0].slice(0, 200))) : resolve(stdout),
    );
  });

async function getJson(fetcher: Fetcher, url: string, token: string, label: string): Promise<any> {
  const res = await fetcher(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok) throw new Error(`${label}: ${body?.error?.message ?? body?.message ?? body?.error ?? `HTTP ${res.status}`}`);
  return body;
}

const fact = (f: Omit<ProviderFact, 'ttlSeconds' | 'fallback'> & Partial<Pick<ProviderFact, 'ttlSeconds' | 'fallback'>>): ProviderFact => ({ ttlSeconds: TTL, fallback: false, ...f });

// ── Vercel ────────────────────────────────────────────────────

/** Included per billing cycle, as Vercel publishes them; the plan's own figures win when the API gives them. */
export const VERCEL_INCLUDED: Record<string, { bandwidthGB: number; invocations: number }> = {
  hobby: { bandwidthGB: 100, invocations: 1_000_000 },
  pro: { bandwidthGB: 1000, invocations: 1_000_000 },
};

/** Bandwidth (GB), invocations and what was billed so far, from FOCUS billing rows (newline-delimited JSON). */
export function vercelUsage(ndjson: string): { bandwidthGB: number; invocations: number; rows: number; billed: number; currency: string } {
  let bandwidthGB = 0;
  let invocations = 0;
  let rows = 0;
  let billed = 0;
  let currency = 'USD';
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    rows++;
    const cost = Number(r.BilledCost ?? 0);
    if (Number.isFinite(cost)) billed += cost;
    if (typeof r.BillingCurrency === 'string' && /^[A-Z]{3}$/.test(r.BillingCurrency)) currency = r.BillingCurrency;
    const service = String(r.ServiceName ?? r.ChargeDescription ?? '').toLowerCase();
    const qty = Number(r.ConsumedQuantity ?? 0);
    const unit = String(r.ConsumedUnit ?? '').toLowerCase();
    if (!Number.isFinite(qty)) continue;
    if (/data transfer|bandwidth/.test(service)) bandwidthGB += unit.includes('tb') ? qty * 1000 : unit.includes('mb') ? qty / 1000 : unit === 'bytes' || unit === 'b' ? qty / 1e9 : qty;
    else if (/invocation/.test(service)) invocations += qty;
  }
  return { bandwidthGB, invocations, rows, billed: Math.round(billed * 100) / 100, currency };
}

export const vercel: ProviderAdapter = {
  id: 'vercel',
  name: 'Vercel',
  capabilities: ['plan', 'renewal', 'bandwidth', 'invocations', 'cost', 'deploys'],
  fields: [
    { key: 'token', label: 'Access token', secret: true, help: 'Vercel › Account Settings › Tokens. Scope it to the team; billing reads need a role that can see usage.' },
    { key: 'teamId', label: 'Team ID (optional)', secret: false, help: 'Team Settings › General. Empty: your personal account.' },
  ],
  async check(creds, ctx) {
    const token = creds.token?.trim();
    if (!token) throw new Error('Vercel: give an access token');
    const teamId = creds.teamId?.trim();
    const owner = teamId ? await getJson(ctx.fetcher, `https://api.vercel.com/v2/teams/${encodeURIComponent(teamId)}`, token, 'Vercel') : (await getJson(ctx.fetcher, 'https://api.vercel.com/v2/user', token, 'Vercel')).user;
    const plan = String(owner?.billing?.plan ?? owner?.plan ?? 'hobby').toLowerCase();
    const periodEnd = Number(owner?.billing?.period?.end) || null;
    const periodStart = Number(owner?.billing?.period?.start) || (periodEnd ? periodEnd - 30 * DAY_MS : new Date(new Date(ctx.now).getFullYear(), new Date(ctx.now).getMonth(), 1).getTime());
    const facts: ProviderFact[] = [fact({ provider: 'vercel', match: [], fallback: true, key: 'plan', type: 'finding', level: 'ok', source: 'Vercel API', data: { category: 'cost', severity: 'low', title: `Vercel plan: ${plan}` } })];
    if (periodEnd) facts.push(fact({ provider: 'vercel', match: [], fallback: true, key: 'plan-renewal', type: 'expiry', level: 'ok', source: 'Vercel API', ttlSeconds: 24 * HOUR, data: { what: `Vercel ${plan} plan`, expiresAt: periodEnd, autoRenew: true } }));

    // Usage: the billing feed (FOCUS) for this cycle. Not every plan or role can read it: then only the plan.
    try {
      const from = new Date(periodStart).toISOString();
      const to = new Date(ctx.now).toISOString();
      const res = await ctx.fetcher(`https://api.vercel.com/v1/billing/charges?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${teamId ? `&teamId=${encodeURIComponent(teamId)}` : ''}`, { headers: { authorization: `Bearer ${token}` } });
      if (res.ok) {
        const usage = vercelUsage(await res.text());
        const included = VERCEL_INCLUDED[plan] ?? VERCEL_INCLUDED.pro;
        if (usage.rows > 0) {
          const resetsAt = periodEnd ?? undefined;
          facts.push(fact({ provider: 'vercel', match: [], fallback: true, key: 'quota:bandwidth', type: 'quota', level: 'ok', source: 'Vercel billing API', data: { metric: 'Bandwidth', used: Math.round(usage.bandwidthGB * 10) / 10, limit: included.bandwidthGB, unit: 'GB', period: 'month', resetsAt } }));
          // What this cycle cost so far, and where it lands at this pace.
          const elapsed = Math.max(1, ctx.now - periodStart);
          const length = (periodEnd ?? periodStart + 30 * DAY_MS) - periodStart;
          facts.push(fact({ provider: 'vercel', match: [], fallback: true, key: 'cost:vercel', type: 'cost', level: 'info', source: 'Vercel billing API', data: { amount: usage.billed, currency: usage.currency, period: 'month', forecast: Math.round((usage.billed * length) / elapsed * 100) / 100 } }));
          facts.push(fact({ provider: 'vercel', match: [], fallback: true, key: 'quota:invocations', type: 'quota', level: 'ok', source: 'Vercel billing API', data: { metric: 'Function invocations', used: Math.round(usage.invocations), limit: included.invocations, unit: 'calls', period: 'month', resetsAt } }));
        }
      }
    } catch {
      // The plan is still worth sending.
    }

    // Production deploys of the last week, for the Stack's time line (lot 10).
    try {
      const since = ctx.now - 8 * DAY_MS;
      const list = await getJson(ctx.fetcher, `https://api.vercel.com/v6/deployments?target=production&limit=50&since=${since}${teamId ? `&teamId=${encodeURIComponent(teamId)}` : ''}`, token, 'Vercel');
      facts.push(...vercelDeployFacts(list?.deployments ?? []));
    } catch {
      // No deploys this time: the rest stands.
    }
    return facts;
  },
};

/** Each production deploy as a change on the Vercel project it belongs to (matched by id or name). */
export function vercelDeployFacts(deployments: any[]): ProviderFact[] {
  const out: ProviderFact[] = [];
  for (const d of deployments.slice(0, 50)) {
    const uid = String(d?.uid ?? d?.id ?? '');
    const at = Number(d?.created ?? d?.createdAt);
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(uid) || !Number.isFinite(at) || at <= 0) continue;
    const sha = typeof d?.meta?.githubCommitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(d.meta.githubCommitSha) ? d.meta.githubCommitSha.toLowerCase() : null;
    const message = typeof d?.meta?.githubCommitMessage === 'string' ? d.meta.githubCommitMessage.split('\n')[0].slice(0, 200) : null;
    const host = typeof d?.url === 'string' && /^[a-z0-9.-]+$/i.test(d.url) ? `https://${d.url}` : null;
    out.push(fact({
      provider: 'vercel', match: [d?.projectId, d?.name].filter((v): v is string => typeof v === 'string' && v.length > 0),
      key: `deploy:${uid}`, type: 'change', level: 'info', source: 'Vercel deployments', ttlSeconds: 24 * HOUR,
      data: { what: 'deploy', ref: sha ? sha.slice(0, 7) : uid.replace(/^dpl_/, '').slice(0, 7), title: message, commit: sha, at, url: host, state: String(d?.readyState ?? d?.state ?? '').toUpperCase() || null },
    }));
  }
  return out;
}

// ── Supabase ──────────────────────────────────────────────────

/** The organisation's plan, per month in USD, as Supabase publishes it (compute add-ons and usage are not included). */
export const SUPABASE_PLAN_USD: Record<string, number> = { free: 0, pro: 25, team: 599 };

/** Database size included per plan (bytes). */
export const SUPABASE_DB_INCLUDED: Record<string, number> = { free: 500e6, pro: 8e9, team: 8e9 };

export function advisorLevel(level: string): ProviderFact['level'] {
  const l = level.toUpperCase();
  return l === 'ERROR' ? 'act' : l === 'WARN' ? 'watch' : 'info';
}

export const supabase: ProviderAdapter = {
  id: 'supabase',
  name: 'Supabase',
  capabilities: ['plan', 'databaseSize', 'securityAdvisors', 'pauseRisk', 'cost', 'migrations'],
  fields: [
    { key: 'token', label: 'Personal access token', secret: true, help: 'supabase.com › Account › Access Tokens. Used to read projects, advisors and the database size.' },
    { key: 'writeToken', label: 'Token for writes (optional)', secret: true, help: 'Only to restore a paused project and keep a free project awake from Orchia Cloud\'s Stack page. Leave it empty and Orchia only reads. Supabase tokens are not scoped: give one you can revoke on its own.' },
  ],
  writeCapabilities: (creds) => (creds.writeToken?.trim() ? ['write:keep-awake', 'write:restore'] : []),
  async act(action, ref, creds, ctx) {
    const token = creds.writeToken?.trim();
    if (!token) throw new Error('Give Supabase a token for writes in Orchia › Settings › Providers first.');
    if (!/^[a-z0-9]{8,40}$/.test(ref)) throw new Error('Not a Supabase project ref');
    if (action === 'restore') {
      const res = await ctx.fetcher(`https://api.supabase.com/v1/projects/${ref}/restore`, { headers: { authorization: `Bearer ${token}`, 'x-orchia-method': 'POST', 'x-orchia-body': '{}' } });
      if (!res.ok) throw new Error(`Supabase did not restore it (HTTP ${res.status}).`);
      return;
    }
    if (action === 'keep-awake') {
      if (!(await keepAwake(ref, token, ctx))) throw new Error('Could not reach the project with its anon key: is it paused?');
      const refs = new Set((creds.keepAwake ?? '').split(',').filter(Boolean));
      refs.add(ref);
      return { ...creds, keepAwake: [...refs].join(',') };
    }
    throw new Error('Unknown action');
  },
  async check(creds, ctx) {
    const token = creds.token?.trim();
    if (!token) throw new Error('Supabase: give an access token');
    const api = (path: string) => getJson(ctx.fetcher, `https://api.supabase.com${path}`, token, 'Supabase');
    const projects: any[] = await api('/v1/projects');
    const plans = new Map<string, string>();
    const facts: ProviderFact[] = [];
    for (const p of projects.slice(0, 30)) {
      const ref = String(p.id ?? p.ref);
      const match = [ref, String(p.name ?? '')].filter(Boolean);
      const org = String(p.organization_id ?? '');
      if (org && !plans.has(org)) plans.set(org, String((await api(`/v1/organizations/${encodeURIComponent(org)}`).catch(() => null))?.plan ?? 'unknown').toLowerCase());
      const plan = plans.get(org) ?? 'unknown';
      const status = String(p.status ?? '');
      facts.push(fact({
        provider: 'supabase', match, key: 'project-status', type: 'status', source: 'Supabase API',
        level: status === 'ACTIVE_HEALTHY' ? 'ok' : status.startsWith('INACTIVE') || status === 'PAUSED' ? 'act' : 'watch',
        data: { state: status === 'ACTIVE_HEALTHY' ? 'ok' : status.startsWith('INACTIVE') || status === 'PAUSED' ? 'down' : 'degraded', detail: `${p.name}: ${status.toLowerCase().replace(/_/g, ' ')} · ${plan} plan` },
      }));
      if (status !== 'ACTIVE_HEALTHY') continue;

      // Free projects pause after a week without requests: warn while there is time to act.
      if (plan === 'free' && (creds.keepAwake ?? '').split(',').includes(ref) && creds.writeToken?.trim()) {
        // Kept awake on the user's request (Stack lot 11): one request through its API each check.
        const awake = await keepAwake(ref, creds.writeToken.trim(), ctx);
        facts.push(fact({
          provider: 'supabase', match, key: 'pause-risk', type: 'finding', source: 'Supabase API', level: awake ? 'ok' : 'watch',
          data: { category: 'reliability', severity: awake ? 'low' : 'moderate', title: awake ? `${p.name} is kept awake by Orchia: one request each hour` : `${p.name} could not be kept awake: its API did not answer` },
        }));
      } else if (plan === 'free') {
        let idleDays: number | null = null;
        try {
          const counts = await api(`/v1/projects/${ref}/analytics/endpoints/usage.api-requests-count`);
          const total = Number((counts?.result ?? [])[0]?.count ?? NaN);
          if (Number.isFinite(total) && total === 0) idleDays = 1;
        } catch {
          idleDays = null;
        }
        facts.push(fact({
          provider: 'supabase', match, key: 'pause-risk', type: 'finding', source: 'Supabase API',
          level: idleDays !== null ? 'watch' : 'info',
          data: { category: 'reliability', severity: idleDays !== null ? 'moderate' : 'low', title: idleDays !== null ? `${p.name} had no API request lately: free projects pause after 7 idle days` : `${p.name} is on the free plan: it pauses after 7 days without requests` },
        }));
      }

      // The database size, through the read-only query endpoint (a POST).
      try {
        const res = await ctx.fetcher(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-orchia-method': 'POST', 'x-orchia-body': JSON.stringify({ query: 'select pg_database_size(current_database())::bigint as bytes' }) },
        });
        const body = JSON.parse(await res.text());
        const bytes = Number(Array.isArray(body) ? body[0]?.bytes : NaN);
        if (res.ok && Number.isFinite(bytes)) {
          facts.push(fact({ provider: 'supabase', match, key: 'quota:database-size', type: 'quota', level: 'ok', source: 'Supabase API', data: { metric: 'Database size', used: Math.round(bytes / 1e6), limit: Math.round((SUPABASE_DB_INCLUDED[plan] ?? SUPABASE_DB_INCLUDED.pro) / 1e6), unit: 'MB', period: 'none' } }));
        }
      } catch {
        /* no size: no quota */
      }

      try {
        const advisors = await api(`/v1/projects/${ref}/advisors/security`);
        for (const lint of (advisors?.lints ?? []).slice(0, 30)) {
          const table = lint.metadata?.name ? `${lint.metadata.schema ?? 'public'}.${lint.metadata.name}` : '';
          facts.push(fact({
            provider: 'supabase', match, key: `advisor:${String(lint.cache_key ?? `${lint.name}:${table}`).slice(0, 150).replace(/[^A-Za-z0-9:._/@-]/g, '-')}`,
            type: 'finding', level: advisorLevel(String(lint.level ?? '')), source: 'Supabase security advisor',
            data: { category: 'security', severity: String(lint.level).toUpperCase() === 'ERROR' ? 'high' : 'moderate', title: String(lint.title ?? lint.name).slice(0, 200) + (table ? ` on ${table}` : ''), detail: String(lint.description ?? '').slice(0, 600), fixUrl: typeof lint.remediation === 'string' && lint.remediation.startsWith('https://') ? lint.remediation : undefined },
          }));
        }
      } catch {
        /* advisors are experimental: no findings this time */
      }

      // The migrations applied, for the Stack's time line (lot 10).
      try {
        facts.push(...supabaseMigrationFacts(match, await api(`/v1/projects/${ref}/database/migrations`)));
      } catch {
        /* no migration history (not made with the CLI): nothing on the time line */
      }
    }
    // One plan per organisation, shared by its projects: the cloud splits it between them.
    const byOrg = new Map<string, string[]>();
    for (const p of projects.slice(0, 30)) {
      const org = String(p.organization_id ?? '');
      if (org) byOrg.set(org, [...(byOrg.get(org) ?? []), String(p.id ?? p.ref), String(p.name ?? '')].filter(Boolean));
    }
    for (const [org, match] of byOrg) {
      const plan = plans.get(org) ?? 'unknown';
      const amount = SUPABASE_PLAN_USD[plan];
      if (amount === undefined) continue;
      facts.push(fact({ provider: 'supabase', match: match.slice(0, 5), key: `cost:supabase-org:${org.replace(/[^A-Za-z0-9:._/@-]/g, '-').slice(0, 100)}`, type: 'cost', level: 'info', source: 'Supabase plan price', ttlSeconds: 24 * HOUR, data: { amount, currency: 'USD', period: 'month' } }));
    }
    return facts;
  },
};

/** One request to a project's REST API with its anon key, so a free project is not paused for idling. */
export async function keepAwake(ref: string, writeToken: string, ctx: ProviderContext): Promise<boolean> {
  try {
    const keys: any[] = await getJson(ctx.fetcher, `https://api.supabase.com/v1/projects/${ref}/api-keys`, writeToken, 'Supabase');
    const anon = keys.find((k) => k?.name === 'anon' || k?.type === 'publishable')?.api_key;
    if (typeof anon !== 'string' || !anon) return false;
    const res = await ctx.fetcher(`https://${ref}.supabase.co/rest/v1/`, { headers: { apikey: anon, authorization: `Bearer ${anon}` } });
    return res.status < 500;
  } catch {
    return false;
  }
}

/** A migration version (YYYYMMDDHHMMSS, UTC) as a time, or null. */
export function migrationTime(version: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(version);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isFinite(t) && t > 0 ? t : null;
}

/**
 * The last 30 migrations of a project as changes. Supabase keeps when a migration was written (its
 * version), not when it ran: the cloud dates one first seen after the previous check by that check.
 */
export function supabaseMigrationFacts(match: string[], migrations: any): ProviderFact[] {
  const list: any[] = Array.isArray(migrations) ? migrations : [];
  return list
    .map((m) => ({ version: String(m?.version ?? ''), name: typeof m?.name === 'string' ? m.name.slice(0, 200) : null }))
    .filter((m) => migrationTime(m.version) !== null)
    .sort((a, b) => a.version.localeCompare(b.version))
    .slice(-30)
    .map((m) => fact({
      provider: 'supabase', match, key: `migration:${m.version}`, type: 'change', level: 'info', source: 'Supabase migrations', ttlSeconds: 24 * HOUR,
      data: { what: 'migration', ref: m.version, title: m.name, at: migrationTime(m.version)! },
    }));
}

// ── Hetzner ───────────────────────────────────────────────────

/** Disk and RAM from `df -B1 -P /` and `free -b` run over SSH. */
export function parseDfFree(out: string): { diskUsed: number; diskTotal: number; ramUsed: number; ramTotal: number } | null {
  const df = out.split('\n').find((l) => /\s\/$/.test(l.trim()));
  const mem = out.split('\n').find((l) => /^Mem:/.test(l.trim()));
  if (!df || !mem) return null;
  const d = df.trim().split(/\s+/);
  const m = mem.trim().split(/\s+/);
  const diskTotal = Number(d[1]);
  const diskUsed = Number(d[2]);
  const ramTotal = Number(m[1]);
  const ramAvailable = Number(m[6] ?? m[3]);
  if (![diskTotal, diskUsed, ramTotal, ramAvailable].every(Number.isFinite)) return null;
  return { diskUsed, diskTotal, ramUsed: ramTotal - ramAvailable, ramTotal };
}

/** The mean CPU over the window, per core (Hetzner reports 100 per core). */
export function meanCpu(series: any, cores: number): number | null {
  const values: number[] = (series?.values ?? []).map((v: any) => Number(v?.[1])).filter((n: number) => Number.isFinite(n));
  if (!values.length) return null;
  return Math.min(100, values.reduce((a, b) => a + b, 0) / values.length / Math.max(1, cores));
}

export const hetzner: ProviderAdapter = {
  id: 'hetzner',
  name: 'Hetzner Cloud',
  capabilities: ['serverStatus', 'cpu', 'ram', 'disk', 'plan', 'cost'],
  fields: [
    { key: 'token', label: 'API token (read only)', secret: true, help: 'Hetzner Cloud Console › your project › Security › API tokens, with Read permission.' },
    { key: 'sshUser', label: 'SSH user for disk and RAM (optional)', secret: false, help: "Hetzner's API has no disk or RAM figures. With a user here, this computer runs `df` and `free` on each server over SSH with your keys. Empty: CPU and status only." },
  ],
  async check(creds, ctx) {
    const token = creds.token?.trim();
    if (!token) throw new Error('Hetzner: give an API token');
    const body = await getJson(ctx.fetcher, 'https://api.hetzner.cloud/v1/servers?per_page=50', token, 'Hetzner');
    const facts: ProviderFact[] = [];
    const sshUser = creds.sshUser?.trim();
    for (const s of (body?.servers ?? []).slice(0, 20)) {
      const ip = s.public_net?.ipv4?.ip ?? null;
      const match = [String(s.id), String(s.name ?? ''), ip].filter(Boolean) as string[];
      const cores = Number(s.server_type?.cores) || 1;
      let cpu: number | null = null;
      try {
        const end = new Date(ctx.now).toISOString();
        const start = new Date(ctx.now - 3600_000).toISOString();
        const m = await getJson(ctx.fetcher, `https://api.hetzner.cloud/v1/servers/${s.id}/metrics?type=cpu&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}&step=300`, token, 'Hetzner');
        cpu = meanCpu(m?.metrics?.time_series?.cpu, cores);
      } catch {
        cpu = null;
      }
      const running = s.status === 'running';
      // Its monthly price where it runs, gross, in euros.
      const where = s.datacenter?.location?.name;
      const price = (s.server_type?.prices ?? []).find((p: any) => p.location === where) ?? (s.server_type?.prices ?? [])[0];
      const monthly = Number(price?.price_monthly?.gross);
      if (Number.isFinite(monthly) && monthly > 0) {
        facts.push(fact({ provider: 'hetzner', match, key: `cost:server:${s.id}`, type: 'cost', level: 'info', source: 'Hetzner API', ttlSeconds: 24 * HOUR, data: { amount: Math.round(monthly * 100) / 100, currency: 'EUR', period: 'month' } }));
      }
      facts.push(fact({
        provider: 'hetzner', match, key: 'server', type: 'status', source: 'Hetzner API',
        level: !running ? 'act' : cpu !== null && cpu > 85 ? 'watch' : 'ok',
        data: { state: running ? 'ok' : 'down', detail: `${s.name} (${s.server_type?.name ?? 'server'}): ${s.status}${cpu !== null ? ` · CPU ${Math.round(cpu)}% over the last hour` : ''}` },
      }));
      if (sshUser && ip && /^[a-z_][a-z0-9_-]{0,31}$/i.test(sshUser)) {
        try {
          const out = await ctx.run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes', `${sshUser}@${ip}`, 'df -B1 -P / && free -b']);
          const r = parseDfFree(out);
          if (r) {
            facts.push(fact({ provider: 'hetzner', match, key: 'quota:disk', type: 'quota', level: 'ok', source: 'SSH (df)', data: { metric: 'Disk', used: Math.round(r.diskUsed / 1e8) / 10, limit: Math.round(r.diskTotal / 1e8) / 10, unit: 'GB', period: 'none' } }));
            facts.push(fact({ provider: 'hetzner', match, key: 'quota:ram', type: 'quota', level: 'ok', source: 'SSH (free)', data: { metric: 'RAM', used: Math.round(r.ramUsed / 1e8) / 10, limit: Math.round(r.ramTotal / 1e8) / 10, unit: 'GB', period: 'none', projectable: false } }));
          }
        } catch {
          /* no SSH access this time: CPU and status only */
        }
      }
    }
    return facts;
  },
};

// ── GitHub (the gh login on this computer) ────────────────────

/** owner/repo from what a stack map may hold: "owner/repo", a GitHub URL, a .git remote. */
export function repoOf(value: string | null): string | null {
  const v = value?.trim().replace(/^git@github\.com:/i, '').replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return v && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v) ? v.toLowerCase() : null;
}

/** How much a Dependabot alert matters: Claude's verdict on its exposure first, then GitHub's dependency scope. */
export function alertLevel(severity: string, exposure: Exposure | null, scope: string | null): ProviderFact['level'] {
  const s = severity.toLowerCase();
  const effective: Exposure = exposure ?? (scope === 'development' ? 'dev' : 'public');
  if (effective === 'dev' || effective === 'unused') return 'info';
  if (effective === 'internal') return s === 'critical' ? 'watch' : 'info';
  return s === 'critical' || s === 'high' ? 'act' : s === 'medium' || s === 'moderate' ? 'watch' : 'info';
}

export const github: ProviderAdapter = {
  id: 'github',
  name: 'GitHub',
  capabilities: ['dependabot', 'ci', 'tokenExpiry'],
  fields: [],
  async check(_creds, ctx) {
    const repos = [...new Set(ctx.components.filter((c) => c.provider === 'github' && (c.kind === 'repo' || c.kind === 'ci')).map((c) => repoOf(c.externalId)).filter(Boolean) as string[])].slice(0, 20);
    const facts: ProviderFact[] = [];
    const gh = async (path: string) => JSON.parse(await ctx.run('gh', ['api', path]));

    // The token gh uses here: a fine-grained token says when it expires.
    try {
      const head = await ctx.run('gh', ['api', '-i', 'user']);
      const m = head.match(/github-authentication-token-expiration:\s*([^\r\n]+)/i);
      const at = m ? Date.parse(m[1].replace(' UTC', 'Z').replace(' ', 'T')) : NaN;
      if (Number.isFinite(at)) {
        const days = (at - ctx.now) / DAY_MS;
        facts.push(fact({ provider: 'github', match: [], fallback: true, key: 'gh-token-expiry', type: 'expiry', source: 'gh', ttlSeconds: 24 * HOUR, level: days < 7 ? 'act' : days < 30 ? 'watch' : 'ok', data: { what: 'GitHub token used on this computer', expiresAt: at, autoRenew: false } }));
      }
    } catch {
      throw new Error('GitHub: gh is not signed in on this computer (run gh auth login)');
    }

    for (const repo of repos) {
      const match = [repo];
      try {
        const info = await gh(`repos/${repo}`);
        const runs = await gh(`repos/${repo}/actions/runs?per_page=20&branch=${encodeURIComponent(info.default_branch ?? 'main')}`);
        const last = (runs?.workflow_runs ?? []).find((r: any) => r.status === 'completed');
        if (last) {
          const ok = last.conclusion === 'success';
          facts.push(fact({ provider: 'github', match, key: 'ci', type: 'status', source: 'GitHub Actions', level: ok ? 'ok' : 'watch', data: { state: ok ? 'ok' : 'degraded', detail: `${last.name}: ${last.conclusion} on ${info.default_branch} (${new Date(last.updated_at).toISOString().slice(0, 10)})` } }));
        }
      } catch {
        /* no access to Actions: no CI signal */
      }
      try {
        const alerts: any[] = await gh(`repos/${repo}/dependabot/alerts?state=open&per_page=100`);
        for (const a of alerts.slice(0, 50)) {
          const ghsa = String(a.security_advisory?.ghsa_id ?? '');
          const verdict = ctx.exposures.get(ghsa) ?? null;
          const scope = a.dependency?.scope ?? null;
          const severity = String(a.security_advisory?.severity ?? a.security_vulnerability?.severity ?? 'low');
          const level = alertLevel(severity, verdict?.exposure ?? null, scope);
          const pkg = a.dependency?.package?.name ?? 'a dependency';
          const why = verdict ? `Claude: ${verdict.exposure} (${verdict.why})` : scope === 'development' ? 'Development dependency (GitHub)' : 'Runtime dependency, exposure not ranked yet';
          facts.push(fact({
            provider: 'github', match, key: `dependabot:${a.number}`, type: 'finding', level, source: 'Dependabot',
            data: { category: 'security', severity: severity.toLowerCase() === 'medium' ? 'moderate' : (['low', 'moderate', 'high', 'critical'].includes(severity.toLowerCase()) ? severity.toLowerCase() : 'low'), title: `${pkg} (${severity.toLowerCase()}): ${String(a.security_advisory?.summary ?? '').slice(0, 200)}`, detail: `${why}. ${a.dependency?.manifest_path ?? ''}`.trim().slice(0, 600), fixUrl: typeof a.html_url === 'string' && a.html_url.startsWith('https://') ? a.html_url : undefined },
          }));
        }
      } catch {
        /* Dependabot off or no access: no alerts */
      }
    }
    return facts;
  },
};

// ── Resend ────────────────────────────────────────────────────

export const resend: ProviderAdapter = {
  id: 'resend',
  name: 'Resend',
  capabilities: ['emailQuota'],
  fields: [{ key: 'apiKey', label: 'API key', secret: true, help: 'resend.com › API Keys. A key with full access is needed to read usage.' }],
  async check(creds, ctx) {
    const key = creds.apiKey?.trim();
    if (!key) throw new Error('Resend: give an API key');
    const body = await getJson(ctx.fetcher, 'https://api.resend.com/usage', key, 'Resend');
    const monthly = body?.monthly ?? body?.data?.monthly ?? body?.quota?.monthly;
    const used = Number(monthly?.used);
    const limit = Number(monthly?.limit);
    if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return [];
    const resetsAt = Date.parse(monthly?.resets_at ?? '') || undefined;
    return [fact({ provider: 'resend', match: [], fallback: true, key: 'quota:emails', type: 'quota', level: 'ok', source: 'Resend API', data: { metric: 'Monthly emails', used, limit, unit: 'emails', period: 'month', resetsAt } })];
  },
};

export const PROVIDERS: ProviderAdapter[] = [vercel, supabase, hetzner, github, resend];

// ── Credentials and reports ───────────────────────────────────

/** One provider's last check, as sent to Orchia Cloud. Settings lists these fields as what is sent. */
export interface RemoteProviderCheck {
  provider: string;
  capabilities: ProviderCapability[];
  state: 'connected' | 'error';
  error: string | null;
  checkedAt: number;
  facts: ProviderFact[];
}

const REFRESH_MS = 60 * 60 * 1000;

export class ProviderStore {
  private readonly file: string;
  private credentials: Record<string, Record<string, string>> = {};
  private reports = new Map<string, RemoteProviderCheck>();
  private refreshing = false;

  constructor(dir: string, private readonly onChange: () => void, private readonly context: () => Omit<ProviderContext, 'fetcher' | 'run' | 'now'>, private readonly io: { fetcher?: Fetcher; run?: Runner } = {}) {
    this.file = join(dir, 'providers.json');
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const a of PROVIDERS) if (raw?.[a.id] && typeof raw[a.id] === 'object') this.credentials[a.id] = raw[a.id];
    } catch (err) {
      console.error(`Could not read ${this.file}:`, err);
    }
  }

  list() {
    return PROVIDERS.map((a) => {
      const creds = this.credentials[a.id];
      const report = this.reports.get(a.id);
      return {
        id: a.id,
        name: a.name,
        capabilities: a.capabilities,
        fields: a.fields.map((f) => ({ ...f, value: f.secret ? (creds?.[f.key] ? '••••' : '') : creds?.[f.key] ?? '' })),
        configured: !!creds,
        state: report?.state ?? null,
        error: report?.error ?? null,
        checkedAt: report?.checkedAt ?? null,
        count: report?.facts.length ?? 0,
      };
    });
  }

  async set(id: string, values: Record<string, unknown>): Promise<void> {
    const adapter = PROVIDERS.find((a) => a.id === id);
    if (!adapter) throw new Error('Unknown provider');
    const old = this.credentials[id] ?? {};
    const next: Record<string, string> = {};
    for (const f of adapter.fields) {
      const v = typeof values[f.key] === 'string' ? (values[f.key] as string).trim() : '';
      next[f.key] = f.secret && v === '••••' ? old[f.key] ?? '' : v.slice(0, 500);
    }
    // What Orchia Cloud asked to keep awake stays, while there is still a token for writes.
    if (old.keepAwake && next.writeToken) next.keepAwake = old.keepAwake;
    this.credentials[id] = next;
    this.save();
    await this.check(adapter);
  }

  /** A write asked from Orchia Cloud (Stack lot 11): only one the credentials allow, then a check so the cloud sees it. */
  async act(provider: string, action: string, target: string): Promise<string | null> {
    const adapter = PROVIDERS.find((a) => a.id === provider);
    const creds = this.credentials[provider];
    if (!adapter || !creds) return `${provider} is not connected in Orchia on this computer.`;
    if (!adapter.act || !(adapter.writeCapabilities?.(creds) ?? []).includes(`write:${action}` as ProviderCapability)) {
      return `Give ${adapter.name} a token for writes in Orchia › Settings › Providers to do this from Orchia Cloud.`;
    }
    const ctx: ProviderContext = { ...this.context(), fetcher: this.io.fetcher ?? postAware(defaultFetch), run: this.io.run ?? defaultRun, now: Date.now() };
    try {
      const kept = await adapter.act(action, target, creds, ctx);
      if (kept) {
        this.credentials[provider] = kept;
        this.save();
      }
    } catch (err) {
      return redactSecrets((err as Error).message).slice(0, 300);
    }
    await this.check(adapter);
    return null;
  }

  remove(id: string) {
    delete this.credentials[id];
    this.reports.delete(id);
    this.save();
    this.onChange();
  }

  report(): RemoteProviderCheck[] {
    return [...this.reports.values()];
  }

  async refresh(force = false) {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      for (const a of PROVIDERS) {
        if (!this.credentials[a.id]) continue;
        const last = this.reports.get(a.id);
        if (!force && last && Date.now() - last.checkedAt < REFRESH_MS) continue;
        await this.check(a);
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async check(adapter: ProviderAdapter) {
    const creds = this.credentials[adapter.id];
    if (!creds) return;
    const ctx: ProviderContext = { ...this.context(), fetcher: this.io.fetcher ?? postAware(defaultFetch), run: this.io.run ?? defaultRun, now: Date.now() };
    try {
      // Nothing that looks like a secret leaves, whatever a provider put in a title.
      const facts = (await adapter.check(creds, ctx)).slice(0, 300).map(cleanFact);
      const capabilities = [...adapter.capabilities, ...(adapter.writeCapabilities?.(creds) ?? [])];
      this.reports.set(adapter.id, { provider: adapter.id, capabilities, state: 'connected', error: null, checkedAt: Date.now(), facts });
    } catch (err) {
      const kept = this.reports.get(adapter.id)?.facts ?? [];
      this.reports.set(adapter.id, { provider: adapter.id, capabilities: adapter.capabilities, state: 'error', error: redactSecrets((err as Error).message).slice(0, 300), checkedAt: Date.now(), facts: kept });
    }
    this.onChange();
  }

  private save() {
    if (Object.keys(this.credentials).length === 0) {
      rmSync(this.file, { force: true });
      return;
    }
    const tmp = `${this.file}.tmp`;
    // Keys to the user's provider accounts: readable by this user only.
    writeFileSync(tmp, JSON.stringify(this.credentials, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9:._/@-]*$/;

/** A fact as Orchia Cloud takes it: strings cut and masked, a bad key dropped. */
export function cleanFact(f: ProviderFact): ProviderFact {
  const clip = (v: unknown, max: number) => (typeof v === 'string' ? redactSecrets(v).slice(0, max) : v);
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f.data)) if (v !== undefined) data[k] = k === 'detail' ? clip(v, f.type === 'status' ? 300 : 600) : k === 'title' ? clip(v, f.type === 'change' ? 200 : 300) : k === 'url' ? clip(v, 300) : k === 'metric' ? clip(v, 80) : k === 'unit' ? clip(v, 20) : clip(v, 120);
  return { ...f, key: KEY.test(f.key) ? f.key.slice(0, 200) : 'fact', match: f.match.map((m) => String(m).slice(0, 300)).slice(0, 5), source: String(f.source).slice(0, 120), data };
}

/** fetch with a POST when an adapter asks for one through the x-orchia-* headers (the Fetcher type only does GET). */
function postAware(base: Fetcher): Fetcher {
  return (url, init) => {
    const h = { ...(init?.headers ?? {}) };
    const method = h['x-orchia-method'];
    const body = h['x-orchia-body'];
    delete h['x-orchia-method'];
    delete h['x-orchia-body'];
    if (method !== 'POST') return base(url, { headers: h });
    return fetch(url, { method: 'POST', headers: h, body, signal: AbortSignal.timeout(20_000) });
  };
}
