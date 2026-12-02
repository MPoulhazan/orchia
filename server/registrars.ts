import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Domain registrars for Orchia Cloud's Renewals & domains tab (lot 5 of the Stack plan, 2026-12-01).
 * Read-only adapters behind one contract: each one says what it can tell (its capabilities), so
 * the cloud shows "unknown" for the rest instead of a wrong "off", and a new registrar (GoDaddy,
 * OVH, Porkbun…) is one more adapter. The credentials stay in this computer's config folder,
 * readable by this user only; only the domains' facts go to the cloud (RemoteRegistrars).
 */

export type Capability = 'expiry' | 'autoRenew' | 'renewalPrice' | 'transferLock' | 'dnssec' | 'nameservers'
  // Stack lot 11: a write, only with a write token the user gave for it.
  | 'write:auto-renew';

export interface RegistrarDomain {
  name: string;
  expiresAt: number | null;
  autoRenew: boolean | null;
  renewalPrice: { amount: number; currency: string } | null;
  locked: boolean | null;
  dnssec: boolean | null;
  nameservers: string[] | null;
  /** Who answers for its DNS: the registrar itself, cloudflare, or the nameservers' domain. */
  dnsHost: string | null;
}

export interface RegistrarField { key: string; label: string; secret: boolean; help: string }

export interface RegistrarAdapter {
  id: string;
  name: string;
  capabilities: Capability[];
  /** What the user types in Settings, in order. */
  fields: RegistrarField[];
  listDomains(credentials: Record<string, string>, fetcher?: Fetcher): Promise<RegistrarDomain[]>;
  /** The writes the credentials allow (Stack lot 11): none unless a write token was given. */
  writeCapabilities?(credentials: Record<string, string>): Capability[];
  act?(action: string, domain: string, credentials: Record<string, string>, fetcher?: Fetcher): Promise<void>;
}

export type Fetcher = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const TIMEOUT_MS = 20_000;
/** fetch, with a write when a call asks for one through the x-orchia-* headers (the Fetcher type only reads). */
const defaultFetch: Fetcher = (url, init) => {
  const headers = { ...(init?.headers ?? {}) };
  const method = headers['x-orchia-method'];
  const body = headers['x-orchia-body'];
  delete headers['x-orchia-method'];
  delete headers['x-orchia-body'];
  return fetch(url, { method: method ?? 'GET', headers, body: method ? body : undefined, signal: AbortSignal.timeout(TIMEOUT_MS) });
};

/** Who serves a domain's DNS, from its nameservers: "cloudflare" for *.ns.cloudflare.com, else their domain. */
export function dnsHostOf(nameservers: string[] | null, registrar: string): string | null {
  if (!nameservers?.length) return null;
  const ns = nameservers.map((n) => n.toLowerCase().replace(/\.$/, ''));
  if (ns.every((n) => n.endsWith('.ns.cloudflare.com'))) return 'cloudflare';
  if (registrar === 'namecheap' && ns.every((n) => /registrar-servers\.com$/.test(n))) return 'namecheap';
  const parts = ns[0].split('.');
  return parts.slice(-2).join('.');
}

// ── Cloudflare ────────────────────────────────────────────────

async function cfGet(path: string, token: string, fetcher: Fetcher): Promise<any> {
  const res = await fetcher(`https://api.cloudflare.com/client/v4${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`Cloudflare answered ${res.status}`);
  }
  if (!res.ok || body.success === false) {
    const msg = body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
    throw new Error(`Cloudflare: ${msg}`);
  }
  return body;
}

export const cloudflare: RegistrarAdapter = {
  id: 'cloudflare',
  name: 'Cloudflare',
  capabilities: ['expiry', 'autoRenew', 'renewalPrice', 'transferLock', 'dnssec', 'nameservers'],
  fields: [
    {
      key: 'token',
      label: 'API token',
      secret: true,
      help: 'A token with read access only: Account › Registrar: Domains: Read (wording may vary), Zone › Zone: Read and Zone › DNS: Read, for all zones.',
    },
    {
      key: 'writeToken',
      label: 'Token for writes (optional)',
      secret: true,
      help: "Only to turn on auto-renew from Orchia Cloud's Renewals tab: a second token with Account › Registrar: Domains: Edit and nothing else. Leave it empty and Orchia only reads.",
    },
  ],
  writeCapabilities: (creds) => (creds.writeToken?.trim() ? ['write:auto-renew'] : []),
  async act(action, domain, creds, fetcher = defaultFetch) {
    const token = creds.writeToken?.trim();
    if (!token) throw new Error('Give Cloudflare a token for writes in Orchia › Settings › Registrars first.');
    if (action !== 'auto-renew') throw new Error('Unknown action');
    const accounts = await cfGet('/accounts?per_page=50', token, fetcher);
    for (const a of accounts.result ?? []) {
      const path = `/accounts/${a.id}/registrar/domains/${encodeURIComponent(domain)}`;
      const found = await cfGet(path, token, fetcher).catch(() => null);
      if (!found) continue;
      const put: Fetcher = (url, init) => fetcher(url, { headers: { ...(init?.headers ?? {}), 'content-type': 'application/json', 'x-orchia-method': 'PUT', 'x-orchia-body': JSON.stringify({ auto_renew: true }) } });
      await cfGet(path, token, put);
      return;
    }
    throw new Error(`Cloudflare: ${domain} is not registered in an account this token can write to.`);
  },
  async listDomains(credentials, fetcher = defaultFetch) {
    const token = credentials.token?.trim();
    if (!token) throw new Error('Cloudflare: give an API token');
    const domains = new Map<string, RegistrarDomain>();

    // Zones: every domain whose DNS is on Cloudflare, registered there or not.
    for (let page = 1; page <= 20; page++) {
      const body = await cfGet(`/zones?per_page=50&page=${page}`, token, fetcher);
      for (const z of body.result ?? []) {
        let dnssec: boolean | null = null;
        try {
          const d = await cfGet(`/zones/${z.id}/dnssec`, token, fetcher);
          dnssec = d.result?.status === 'active';
        } catch {
          dnssec = null;
        }
        const nameservers: string[] = z.name_servers ?? [];
        domains.set(z.name, { name: z.name, expiresAt: null, autoRenew: null, renewalPrice: null, locked: null, dnssec, nameservers, dnsHost: dnsHostOf(nameservers, 'cloudflare') ?? 'cloudflare' });
      }
      if (page >= (body.result_info?.total_pages ?? 1)) break;
    }

    // Registrar: the domains registered at Cloudflare, per account. A token without that right still gives the zones.
    const accounts = await cfGet('/accounts?per_page=50', token, fetcher).catch(() => ({ result: [] }));
    for (const a of accounts.result ?? []) {
      const body = await cfGet(`/accounts/${a.id}/registrar/domains`, token, fetcher).catch(() => null);
      for (const d of body?.result ?? []) {
        const name = String(d.name ?? d.id ?? '').toLowerCase();
        if (!name) continue;
        const known = domains.get(name);
        const fee = Number(d.fees?.renewal_fee ?? d.renewal_fee);
        domains.set(name, {
          name,
          expiresAt: d.expires_at ? Date.parse(d.expires_at) || null : null,
          autoRenew: typeof d.auto_renew === 'boolean' ? d.auto_renew : null,
          // Cloudflare sells at cost, in US dollars.
          renewalPrice: Number.isFinite(fee) && fee > 0 ? { amount: fee, currency: 'USD' } : null,
          locked: typeof d.locked === 'boolean' ? d.locked : null,
          dnssec: known?.dnssec ?? null,
          nameservers: known?.nameservers ?? null,
          dnsHost: known?.dnsHost ?? null,
        });
      }
    }
    return [...domains.values()];
  },
};

// ── Namecheap ─────────────────────────────────────────────────

/** The attributes of each `<tag …/>` in an XML answer. Namecheap's answers are flat enough for this. */
export function xmlTags(xml: string, tag: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const re = new RegExp(`<${tag}\\b([^>]*?)/?>`, 'g');
  for (const m of xml.matchAll(re)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[a[1]] = a[2].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    out.push(attrs);
  }
  return out;
}

export function namecheapError(xml: string): string | null {
  if (!/Status="ERROR"/i.test(xml)) return null;
  const m = xml.match(/<Error\b[^>]*>([^<]*)<\/Error>/);
  return m ? m[1].trim() : 'Namecheap answered with an error';
}

/** "12/10/2026" (Namecheap's US dates) as a timestamp. */
export function usDate(value: string | undefined): number | null {
  const m = value?.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])) : null;
}

export const namecheap: RegistrarAdapter = {
  id: 'namecheap',
  name: 'Namecheap',
  // Namecheap's API has no DNSSEC status: the cloud shows it as unknown.
  capabilities: ['expiry', 'autoRenew', 'renewalPrice', 'transferLock', 'nameservers'],
  fields: [
    { key: 'apiUser', label: 'API user', secret: false, help: 'Your Namecheap username, under Profile › Tools › API Access.' },
    { key: 'apiKey', label: 'API key', secret: true, help: 'From the same page. Namecheap only answers calls from an IP you allow there.' },
    { key: 'clientIp', label: 'This computer\'s public IP', secret: false, help: 'The IP allowed in Namecheap\'s API Access page. Calls go from this computer.' },
  ],
  async listDomains(credentials, fetcher = defaultFetch) {
    const user = credentials.apiUser?.trim();
    const key = credentials.apiKey?.trim();
    const ip = credentials.clientIp?.trim();
    if (!user || !key || !ip) throw new Error('Namecheap: give the API user, the API key and this computer\'s allowed IP');
    const call = async (command: string, extra: Record<string, string> = {}) => {
      const q = new URLSearchParams({ ApiUser: user, ApiKey: key, UserName: user, ClientIp: ip, Command: command, ...extra });
      const res = await fetcher(`https://api.namecheap.com/xml.response?${q}`);
      const xml = await res.text();
      const error = namecheapError(xml);
      if (error) throw new Error(`Namecheap: ${error}`);
      if (!res.ok) throw new Error(`Namecheap answered ${res.status}`);
      return xml;
    };

    const rows: Record<string, string>[] = [];
    for (let page = 1; page <= 20; page++) {
      const xml = await call('namecheap.domains.getList', { PageSize: '100', Page: String(page) });
      const found = xmlTags(xml, 'Domain');
      rows.push(...found);
      const total = Number(xml.match(/<TotalItems>(\d+)<\/TotalItems>/)?.[1] ?? found.length);
      if (rows.length >= total || found.length === 0) break;
    }

    // One price per TLD, the renewal for a year.
    const prices = new Map<string, RegistrarDomain['renewalPrice']>();
    for (const tld of new Set(rows.map((r) => r.Name?.split('.').slice(1).join('.').toLowerCase()).filter(Boolean))) {
      try {
        const xml = await call('namecheap.users.getPricing', { ProductType: 'DOMAIN', ActionName: 'RENEW', ProductName: tld.toUpperCase() });
        const year = xmlTags(xml, 'Price').find((p) => p.Duration === '1' && /year/i.test(p.DurationType ?? 'YEAR')) ?? xmlTags(xml, 'Price')[0];
        const amount = Number(year?.YourPrice || year?.Price);
        prices.set(tld, Number.isFinite(amount) && amount > 0 ? { amount, currency: year?.Currency || 'USD' } : null);
      } catch {
        prices.set(tld, null);
      }
    }

    const domains: RegistrarDomain[] = [];
    for (const r of rows) {
      const name = r.Name?.toLowerCase();
      if (!name) continue;
      const [sld, ...rest] = name.split('.');
      let nameservers: string[] | null = null;
      try {
        const xml = await call('namecheap.domains.dns.getList', { SLD: sld, TLD: rest.join('.') });
        nameservers = [...xml.matchAll(/<Nameserver>([^<]+)<\/Nameserver>/g)].map((m) => m[1].trim().toLowerCase());
      } catch {
        nameservers = null;
      }
      domains.push({
        name,
        expiresAt: usDate(r.Expires),
        autoRenew: r.AutoRenew === undefined ? null : r.AutoRenew === 'true',
        renewalPrice: prices.get(rest.join('.')) ?? null,
        locked: r.IsLocked === undefined ? null : r.IsLocked === 'true',
        dnssec: null,
        nameservers,
        dnsHost: r.IsOurDNS === 'true' ? 'namecheap' : dnsHostOf(nameservers, 'namecheap'),
      });
    }
    return domains;
  },
};

export const ADAPTERS: RegistrarAdapter[] = [cloudflare, namecheap];

// ── Credentials and reports ───────────────────────────────────

/** One registrar's last check, as sent to Orchia Cloud. Settings lists these fields as what is sent. */
export interface RemoteRegistrar {
  registrar: string;
  capabilities: Capability[];
  state: 'connected' | 'error';
  error: string | null;
  checkedAt: number;
  domains: RegistrarDomain[];
}

const REFRESH_MS = 12 * 60 * 60 * 1000;
/** The domain names Orchia Cloud takes (its schema in services/stackRegistrars.ts). */
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export class RegistrarStore {
  private readonly file: string;
  private credentials: Record<string, Record<string, string>> = {};
  private reports = new Map<string, RemoteRegistrar>();
  private refreshing = false;

  constructor(dir: string, private readonly onChange: () => void, private readonly fetcher?: Fetcher) {
    this.file = join(dir, 'registrars.json');
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const a of ADAPTERS) if (raw?.[a.id] && typeof raw[a.id] === 'object') this.credentials[a.id] = raw[a.id];
    } catch (err) {
      console.error(`Could not read ${this.file}:`, err);
    }
  }

  /** What Settings shows: which registrars are set up, never a secret. */
  list() {
    return ADAPTERS.map((a) => {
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
        domains: report?.domains.length ?? 0,
      };
    });
  }

  /** Saves a registrar's credentials (a secret left as "••••" keeps the saved one) and checks them at once. */
  async set(id: string, values: Record<string, unknown>): Promise<void> {
    const adapter = ADAPTERS.find((a) => a.id === id);
    if (!adapter) throw new Error('Unknown registrar');
    const old = this.credentials[id] ?? {};
    const next: Record<string, string> = {};
    for (const f of adapter.fields) {
      const v = typeof values[f.key] === 'string' ? (values[f.key] as string).trim() : '';
      next[f.key] = f.secret && v === '••••' ? old[f.key] ?? '' : v.slice(0, 500);
    }
    this.credentials[id] = next;
    this.save();
    await this.check(adapter);
  }

  /** A write asked from Orchia Cloud (Stack lot 11): only one the credentials allow, on a domain this registrar reported; then a check so the cloud sees it. */
  async act(registrar: string, action: string, domain: string): Promise<string | null> {
    const adapter = ADAPTERS.find((a) => a.id === registrar);
    const creds = this.credentials[registrar];
    if (!adapter || !creds) return `${registrar} is not connected in Orchia on this computer.`;
    if (!adapter.act || !(adapter.writeCapabilities?.(creds) ?? []).includes(`write:${action}` as Capability)) {
      return `Give ${adapter.name} a token for writes in Orchia › Settings › Registrars to do this from Orchia Cloud.`;
    }
    const name = domain.toLowerCase();
    if (!DOMAIN.test(name) || !this.reports.get(registrar)?.domains.some((d) => d.name === name)) return `${adapter.name} did not report ${domain.slice(0, 100)}.`;
    try {
      await adapter.act(action, name, creds, this.fetcher);
    } catch (err) {
      return (err as Error).message.slice(0, 300);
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

  /** The registrars' last checks; empty when none is set up. */
  report(): RemoteRegistrar[] {
    return [...this.reports.values()];
  }

  /** Checks every configured registrar whose last check is older than its period (or all, with force). */
  async refresh(force = false) {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      for (const a of ADAPTERS) {
        if (!this.credentials[a.id]) continue;
        const last = this.reports.get(a.id);
        if (!force && last && Date.now() - last.checkedAt < REFRESH_MS) continue;
        await this.check(a);
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async check(adapter: RegistrarAdapter) {
    const creds = this.credentials[adapter.id];
    if (!creds) return;
    try {
      // Only names Orchia Cloud takes: one odd entry must not get the whole report refused.
      const domains = (await adapter.listDomains(creds, this.fetcher)).filter((d) => DOMAIN.test(d.name));
      const capabilities = [...adapter.capabilities, ...(adapter.writeCapabilities?.(creds) ?? [])];
      this.reports.set(adapter.id, { registrar: adapter.id, capabilities, state: 'connected', error: null, checkedAt: Date.now(), domains: domains.slice(0, 300) });
    } catch (err) {
      const message = (err as Error).message.slice(0, 300);
      const kept = this.reports.get(adapter.id)?.domains ?? [];
      this.reports.set(adapter.id, { registrar: adapter.id, capabilities: adapter.capabilities, state: 'error', error: message, checkedAt: Date.now(), domains: kept });
    }
    this.onChange();
  }

  private save() {
    const tmp = `${this.file}.tmp`;
    if (Object.keys(this.credentials).length === 0) {
      rmSync(this.file, { force: true });
      return;
    }
    // Credentials for the user's registrar accounts: readable by this user only.
    writeFileSync(tmp, JSON.stringify(this.credentials, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
