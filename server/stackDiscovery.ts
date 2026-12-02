import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { redactSecrets } from './secrets.ts';

/**
 * Stack discovery for Orchia Cloud's Stack page (lot 2 of the Stack plan, 2026-12-01).
 * With "Stack on Orchia Cloud" on, the cloud's "Rescan with Claude" starts a session in a project
 * with discoveryPrompt(): Claude reads the repo (and the Vercel or Supabase connectors when the
 * project has them, read only) and writes the inventory to `.orchia/stack.json`. StackInventories
 * reads that file in every project and the cloud link sends it, cleaned: components only (what
 * a brick does, who provides it, its plan and region), never a secret or a variable's value.
 */

export const STACK_FILE = join('.orchia', 'stack.json');

export const STACK_KINDS = [
  'hosting', 'compute', 'database', 'storage', 'auth', 'dns', 'domain', 'cert',
  'cdn', 'email', 'payments', 'llm', 'ci', 'repo', 'queue', 'monitoring', 'other',
] as const;
export type StackKind = (typeof STACK_KINDS)[number];
const CONFIDENCE = ['declared', 'discovered', 'measured'] as const;
type Confidence = (typeof CONFIDENCE)[number];

/** One component as Orchia Cloud takes it (its schema `stackComponentInput`, without the project). */
export interface RemoteStackComponent {
  key: string;
  kind: StackKind;
  provider: string;
  name: string;
  externalId: string | null;
  plan: string | null;
  region: string | null;
  consoleUrl: string | null;
  confidence: Confidence;
}

/** One project's inventory, as sent to Orchia Cloud. Settings lists these fields as what is sent. */
export interface RemoteStack {
  project: string;
  /** When Claude wrote the file: the cloud ignores an inventory it already took. */
  discoveredAt: number;
  components: RemoteStackComponent[];
  dependencies: { from: string; to: string }[];
}

const MAX_COMPONENTS = 150;
const MAX_DEPENDENCIES = 400;
const KEY = /^[A-Za-z0-9][A-Za-z0-9:._/@-]*$/;

const text = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const t = redactSecrets(value.trim());
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const httpsUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const u = new URL(value);
    // A console link with a token in its query is no link to send.
    return u.protocol === 'https:' && redactSecrets(value) === value ? value : null;
  } catch {
    return null;
  }
};

/**
 * What Orchia Cloud will take from a `.orchia/stack.json`: components it would refuse are dropped
 * one by one (a wrong kind, a bad key, a repeated key), so one mistake of Claude's never loses the
 * whole inventory. Null when the file holds no component list at all.
 */
export function cleanInventory(raw: unknown, project: string, discoveredAt: number): RemoteStack | null {
  const r = raw as { components?: unknown; dependencies?: unknown } | null;
  if (!r || typeof r !== 'object' || !Array.isArray(r.components)) return null;
  const components: RemoteStackComponent[] = [];
  const keys = new Set<string>();
  for (const c of r.components as any[]) {
    if (components.length >= MAX_COMPONENTS) break;
    const key = typeof c?.key === 'string' ? c.key.trim() : '';
    if (!key || key.length > 200 || !KEY.test(key) || keys.has(key) || redactSecrets(key) !== key) continue;
    if (!STACK_KINDS.includes(c.kind)) continue;
    const provider = text(c.provider, 60)?.toLowerCase();
    const name = text(c.name, 120);
    if (!provider || !name) continue;
    keys.add(key);
    components.push({
      key,
      kind: c.kind,
      provider,
      name,
      externalId: text(c.externalId, 300),
      plan: text(c.plan, 80),
      region: text(c.region, 80),
      consoleUrl: httpsUrl(c.consoleUrl),
      confidence: CONFIDENCE.includes(c.confidence) ? c.confidence : 'declared',
    });
  }
  const dependencies: { from: string; to: string }[] = [];
  const seen = new Set<string>();
  for (const d of Array.isArray(r.dependencies) ? (r.dependencies as any[]) : []) {
    if (dependencies.length >= MAX_DEPENDENCIES) break;
    if (typeof d?.from !== 'string' || typeof d?.to !== 'string' || d.from === d.to) continue;
    if (!keys.has(d.from) || !keys.has(d.to) || seen.has(`${d.from}\n${d.to}`)) continue;
    seen.add(`${d.from}\n${d.to}`);
    dependencies.push({ from: d.from, to: d.to });
  }
  return { project: text(project, 100) ?? 'project', discoveredAt: Math.round(discoveredAt), components, dependencies };
}

export type Exposure = 'public' | 'internal' | 'dev' | 'unused';
const EXPOSURES: Exposure[] = ['public', 'internal', 'dev', 'unused'];

/** Claude's ranking of the open Dependabot alerts (Stack lot 6), by GHSA id. Kept on this computer. */
export function parseExposures(raw: unknown): Map<string, { exposure: Exposure; why: string }> {
  const out = new Map<string, { exposure: Exposure; why: string }>();
  const alerts = (raw as { alerts?: unknown } | null)?.alerts;
  if (!Array.isArray(alerts)) return out;
  for (const a of alerts.slice(0, 200) as any[]) {
    const ghsa = typeof a?.ghsa === 'string' ? a.ghsa.trim() : '';
    if (!/^GHSA(-[a-z0-9]{4}){3}$/i.test(ghsa) || !EXPOSURES.includes(a.exposure)) continue;
    out.set(ghsa, { exposure: a.exposure, why: text(a.why, 160) ?? '' });
  }
  return out;
}

/** The prompt of a discovery session. Claude only reads and writes the one file. */
export function discoveryPrompt(): string {
  return [
    'Map this project\'s stack for Orchia Cloud\'s Stack page. Read only: change nothing but the one file below, and do not commit.',
    '',
    '1. Read what declares the stack, where it exists: package.json (and other manifests), vercel.json, netlify.toml, supabase/ (config.toml, migrations), docker-compose*.yml, Dockerfile, Caddyfile or nginx configs, .env.example (variable NAMES only: never open .env files and never copy a value), wrangler.toml, fly.toml, render.yaml, the CI workflows in .github/workflows, and the README.',
    '2. If this session has the Vercel or Supabase connectors, confirm what you found with their read-only tools (list and get projects: plan, region, ids). Never call a tool that changes anything. Without them, keep what the repo says.',
    `3. Write ${STACK_FILE.replace(/\\/g, '/')} (create the folder) with exactly this JSON shape:`,
    '{',
    '  "components": [',
    '    { "key": "database:supabase", "kind": "database", "provider": "supabase", "name": "Postgres", "externalId": "the project ref", "plan": "pro", "region": "ca-central-1", "consoleUrl": "https://…", "confidence": "discovered" }',
    '  ],',
    '  "dependencies": [ { "from": "hosting:vercel", "to": "database:supabase" } ]',
    '}',
    `   - kind is one of: ${STACK_KINDS.join(', ')}.`,
    '   - key: stable and short, letters, digits and : . _ / @ - only ("kind:provider", plus a suffix when there are two).',
    '   - provider: lowercase name (vercel, supabase, hetzner, cloudflare, namecheap, github, stripe, resend, anthropic…).',
    '   - externalId: the provider\'s own id when known (Vercel project id, Supabase ref, server id, the domain name for a domain), else null. plan, region, consoleUrl: null when unknown.',
    '   - confidence: "declared" when only the repo says it, "discovered" when a connector confirmed it.',
    '   - Include the domain(s) the project is served on (kind "domain", externalId the domain), the repo and its CI, and every third-party service the code calls (email, payments, AI, monitoring).',
    '   - dependencies: "from depends on to", following requests (web → API → database, API → email).',
    '   - Never write a secret, a key, a password or a variable\'s value anywhere in the file.',
    '4. If the repo is on GitHub and `gh` works here, list its open Dependabot alerts (gh api "repos/OWNER/REPO/dependabot/alerts?state=open&per_page=100") and rank each one by its real exposure, reading how the vulnerable package is used in the code. Add them to the same file as "alerts": [ { "ghsa": "GHSA-…", "exposure": "public" | "internal" | "dev" | "unused", "why": "one short line" } ]. public: reachable from the internet in production; internal: in production but only behind auth or on a private network; dev: build, test or tooling only; unused: installed but never imported. When unsure, say public.',
    '5. End with a short list of what you found, and what you could not confirm.',
  ].join('\n');
}

/** The inventories of the projects, read from their `.orchia/stack.json`, cached by modification time. */
export class StackInventories {
  private cache = new Map<string, { mtimeMs: number; stack: RemoteStack | null; exposures: ReturnType<typeof parseExposures> }>();
  private list: RemoteStack[] = [];
  private ranked = new Map<string, { exposure: Exposure; why: string }>();

  /** The last inventories read, one per project that has the file. */
  get(): RemoteStack[] {
    return this.list;
  }

  /** Claude's ranking of the Dependabot alerts across the projects, by GHSA id (Stack lot 6). */
  exposures(): Map<string, { exposure: Exposure; why: string }> {
    return this.ranked;
  }

  /** Reads the files again where they changed; returns true when the list changed. */
  async refresh(projects: { name: string; path: string }[]): Promise<boolean> {
    const next: RemoteStack[] = [];
    const ranked = new Map<string, { exposure: Exposure; why: string }>();
    const cache = new Map<string, { mtimeMs: number; stack: RemoteStack | null; exposures: ReturnType<typeof parseExposures> }>();
    for (const p of projects) {
      const file = join(p.path, STACK_FILE);
      const id = `${p.path}\n${p.name}`;
      let mtimeMs: number;
      try {
        mtimeMs = (await stat(file)).mtimeMs;
      } catch {
        continue; // no inventory yet
      }
      let entry = this.cache.get(id);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        let stack: RemoteStack | null = null;
        let exposures = new Map<string, { exposure: Exposure; why: string }>();
        try {
          const raw = JSON.parse(await readFile(file, 'utf8'));
          stack = cleanInventory(raw, p.name, mtimeMs);
          exposures = parseExposures(raw);
        } catch {
          stack = null; // being written, or not JSON: kept out until it is
        }
        entry = { mtimeMs, stack, exposures };
      }
      cache.set(id, entry);
      if (entry.stack) next.push(entry.stack);
      for (const [ghsa, v] of entry.exposures) ranked.set(ghsa, v);
    }
    this.cache = cache;
    this.ranked = ranked;
    const changed = JSON.stringify(next) !== JSON.stringify(this.list);
    this.list = next;
    return changed;
  }
}
