import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advisorLevel, alertLevel, cleanFact, migrationTime, supabaseMigrationFacts, vercelDeployFacts, github, hetzner, meanCpu, parseDfFree, repoOf, resend, supabase, vercel, vercelUsage, type ProviderContext } from '../server/providerChecks.ts';
import { parseExposures } from '../server/stackDiscovery.ts';
import type { Fetcher } from '../server/registrars.ts';

// Stack lot 6: read-only provider checks, each turned into facts for the cloud, without network.

const NOW = Date.UTC(2026, 11, 2, 12);
const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

function fetcher(routes: [RegExp, unknown, number?][]): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const hit = routes.find(([re]) => re.test(url));
    const status = hit?.[2] ?? (hit ? 200 : 404);
    const body = hit ? (typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1])) : '{"message":"not found"}';
    return { ok: status < 400, status, text: async () => body };
  }) as Fetcher & { calls: string[] };
  f.calls = calls;
  return f;
}

function ctx(over: Partial<ProviderContext> = {}): ProviderContext {
  return { components: [], exposures: new Map(), fetcher: fetcher([]), run: async () => { throw new Error('no command'); }, now: NOW, ...over };
}

test('Resend: the monthly quota with its reset', async () => {
  const facts = await resend.check({ apiKey: 're_x' }, ctx({ fetcher: fetcher([[/api\.resend\.com\/usage/, { monthly: { used: 2140, limit: 3000, resets_at: '2026-12-31T00:00:00Z' } }]]) }));
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0].data, { metric: 'Monthly emails', used: 2140, limit: 3000, unit: 'emails', period: 'month', resetsAt: Date.parse('2026-12-31T00:00:00Z') });
  assert.equal(facts[0].fallback, true, 'account-wide: on every Resend component');
});

test('Vercel: plan, renewal and usage from the billing feed', async () => {
  const ndjson = [
    JSON.stringify({ ServiceName: 'Fast Data Transfer', ConsumedQuantity: 41.5, ConsumedUnit: 'GB', BilledCost: 0, BillingCurrency: 'USD' }),
    JSON.stringify({ ServiceName: 'Fast Data Transfer', ConsumedQuantity: 500, ConsumedUnit: 'MB' }),
    JSON.stringify({ ServiceName: 'Function Invocations', ConsumedQuantity: 412000, ConsumedUnit: 'Invocations', BilledCost: 0 }),
    JSON.stringify({ ServiceName: 'Pro plan', BilledCost: 20, BillingCurrency: 'USD' }),
  ].join('\n');
  assert.deepEqual(vercelUsage(ndjson), { bandwidthGB: 42, invocations: 412000, rows: 4, billed: 20, currency: 'USD' });
  const end = NOW + 13 * 86_400_000;
  const f = fetcher([
    [/\/v2\/teams\/team_1/, { id: 'team_1', billing: { plan: 'pro', period: { start: NOW - 17 * 86_400_000, end } } }],
    [/\/v1\/billing\/charges/, ndjson],
  ]);
  const facts = await vercel.check({ token: 't', teamId: 'team_1' }, ctx({ fetcher: f }));
  assert.deepEqual(facts.map((x) => x.key), ['plan', 'plan-renewal', 'quota:bandwidth', 'cost:vercel', 'quota:invocations']);
  const cost = facts.find((x) => x.key === 'cost:vercel')!;
  assert.equal(cost.data.amount, 20);
  assert.equal(cost.data.forecast, 35.29, '20 in 17 days of a 30-day cycle');
  assert.equal(facts[2].data.limit, 1000);
  assert.equal(facts[2].data.resetsAt, end);
  assert.ok(f.calls.some((u) => u.includes('teamId=team_1')));
});

test('Supabase: status, pause risk of a free project, size and advisors', async () => {
  const f = fetcher([
    [/\/v1\/projects$/, [{ id: 'abcd', name: 'mtl-events', organization_id: 'org1', status: 'ACTIVE_HEALTHY' }]],
    [/\/v1\/organizations\/org1/, { plan: 'free' }],
    [/usage\.api-requests-count/, { result: [{ count: 0 }] }],
    [/database\/query/, [{ bytes: 412_000_000 }]],
    [/advisors\/security/, { lints: [{ name: 'rls_disabled_in_public', title: 'RLS Disabled in Public', level: 'ERROR', description: 'Table is public without RLS', metadata: { schema: 'public', name: 'quotes' }, cache_key: 'rls_disabled_in_public_public_quotes' }] }],
  ]);
  const facts = await supabase.check({ token: 'sbp_x' }, ctx({ fetcher: f }));
  const byKey = Object.fromEntries(facts.map((x) => [x.key, x]));
  assert.equal(byKey['project-status'].level, 'ok');
  assert.equal(byKey['pause-risk'].level, 'watch');
  assert.deepEqual(byKey['quota:database-size'].data, { metric: 'Database size', used: 412, limit: 500, unit: 'MB', period: 'none' });
  const advisor = facts.find((x) => x.key.startsWith('advisor:'))!;
  assert.equal(advisor.level, 'act');
  assert.match(String(advisor.data.title), /RLS Disabled in Public on public\.quotes/);
  assert.deepEqual(byKey['project-status'].match, ['abcd', 'mtl-events']);
  assert.deepEqual(byKey['cost:supabase-org:org1'].data, { amount: 0, currency: 'USD', period: 'month' }, 'free plan');
  assert.deepEqual(byKey['cost:supabase-org:org1'].match, ['abcd', 'mtl-events']);
  assert.equal(advisorLevel('WARN'), 'watch');
  assert.equal(advisorLevel('INFO'), 'info');
});

test('Hetzner: status and CPU from the API, disk and RAM over SSH', async () => {
  const f = fetcher([
    [/\/v1\/servers\?/, { servers: [{ id: 42, name: 'cpx22', status: 'running', datacenter: { location: { name: 'nbg1' } }, server_type: { name: 'cpx22', cores: 2, prices: [{ location: 'fsn1', price_monthly: { gross: '9.00' } }, { location: 'nbg1', price_monthly: { gross: '8.39' } }] }, public_net: { ipv4: { ip: '203.0.113.9' } } }] }],
    [/\/servers\/42\/metrics/, { metrics: { time_series: { cpu: { values: [[1, '60'], [2, '80']] } } } }],
  ]);
  const commands: string[][] = [];
  const run = async (file: string, args: string[]) => {
    commands.push([file, ...args]);
    return 'Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 80000000000 61000000000 19000000000 77% /\n              total        used        free      shared  buff/cache   available\nMem:     4000000000  2500000000   300000000    10000000  1200000000  900000000\nSwap: 0 0 0\n';
  };
  const facts = await hetzner.check({ token: 'h', sshUser: 'root' }, ctx({ fetcher: f, run }));
  const byKey = Object.fromEntries(facts.map((x) => [x.key, x]));
  assert.match(String(byKey.server.data.detail), /CPU 35% over the last hour/, '70 of 200 for 2 cores');
  assert.deepEqual(byKey['quota:disk'].data, { metric: 'Disk', used: 61, limit: 80, unit: 'GB', period: 'none' });
  assert.equal(byKey['quota:ram'].data.used, 3.1);
  assert.equal(byKey['quota:ram'].data.projectable, false);
  assert.deepEqual(commands[0].slice(0, 7), ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=yes']);
  assert.deepEqual(byKey.server.match, ['42', 'cpx22', '203.0.113.9']);
  assert.deepEqual(byKey['cost:server:42'].data, { amount: 8.39, currency: 'EUR', period: 'month' }, 'the price where it runs');

  const noSsh = await hetzner.check({ token: 'h', sshUser: 'root; rm -rf /' }, ctx({ fetcher: f, run }));
  assert.equal(noSsh.some((x) => x.key === 'quota:disk'), false, 'a strange SSH user is never run');
  assert.equal(parseDfFree('nothing'), null);
  assert.equal(meanCpu({ values: [] }, 2), null);
});

test('GitHub: CI, Dependabot alerts ranked by Claude first, and the gh token expiry', async () => {
  const run = async (_file: string, args: string[]) => {
    const path = args[args.length - 1];
    if (args.includes('-i')) return 'HTTP/2.0 200 OK\ngithub-authentication-token-expiration: 2026-12-20 10:00:00 UTC\n\n{}';
    if (path === 'repos/me/lilaos') return JSON.stringify({ default_branch: 'main' });
    if (path.startsWith('repos/me/lilaos/actions/runs')) return JSON.stringify({ workflow_runs: [{ status: 'in_progress' }, { status: 'completed', conclusion: 'failure', name: 'CI', updated_at: '2026-12-01T10:00:00Z' }] });
    if (path.startsWith('repos/me/lilaos/dependabot/alerts')) {
      return JSON.stringify([
        { number: 7, html_url: 'https://github.com/me/lilaos/security/dependabot/7', security_advisory: { ghsa_id: 'GHSA-aaaa-bbbb-cccc', severity: 'high', summary: 'Prototype pollution' }, dependency: { scope: 'runtime', manifest_path: 'package-lock.json', package: { name: 'next' } } },
        { number: 8, security_advisory: { ghsa_id: 'GHSA-dddd-eeee-ffff', severity: 'critical', summary: 'RCE' }, dependency: { scope: 'runtime', package: { name: 'vitest' } } },
        { number: 9, security_advisory: { ghsa_id: 'GHSA-gggg-hhhh-iiii', severity: 'high', summary: 'ReDoS' }, dependency: { scope: 'development', package: { name: 'eslint' } } },
      ]);
    }
    throw new Error(`unexpected ${path}`);
  };
  const facts = await github.check({}, ctx({
    run,
    components: [{ key: 'repo', kind: 'repo', provider: 'github', name: 'Repo', externalId: 'https://github.com/me/lilaos.git', plan: null, region: null, consoleUrl: null, confidence: 'declared' }],
    exposures: new Map([['GHSA-dddd-eeee-ffff', { exposure: 'dev', why: 'test runner only' }]]),
  }));
  const byKey = Object.fromEntries(facts.map((x) => [x.key, x]));
  assert.equal(byKey['gh-token-expiry'].level, 'watch', '18 days left');
  assert.equal(byKey.ci.data.state, 'degraded');
  assert.equal(byKey['dependabot:7'].level, 'act', 'high and public by default');
  assert.equal(byKey['dependabot:8'].level, 'info', 'critical, but Claude says dev only');
  assert.match(String(byKey['dependabot:8'].data.detail), /Claude: dev \(test runner only\)/);
  assert.equal(byKey['dependabot:9'].level, 'info', 'a development dependency');
  assert.deepEqual(byKey.ci.match, ['me/lilaos']);
});

test('levels, repos, exposures and the cleaning of facts', () => {
  assert.equal(alertLevel('high', 'internal', 'runtime'), 'info');
  assert.equal(alertLevel('critical', 'internal', 'runtime'), 'watch');
  assert.equal(alertLevel('medium', null, 'runtime'), 'watch');
  assert.equal(repoOf('git@github.com:Me/Repo.git'), 'me/repo');
  assert.equal(repoOf('not a repo'), null);
  const ex = parseExposures({ alerts: [{ ghsa: 'GHSA-aaaa-bbbb-cccc', exposure: 'internal', why: 'admin only' }, { ghsa: 'bad', exposure: 'public' }, { ghsa: 'GHSA-dddd-eeee-ffff', exposure: 'maybe' }] });
  assert.deepEqual([...ex.keys()], ['GHSA-aaaa-bbbb-cccc']);
  const cleaned = cleanFact({ provider: 'x', match: ['a'], fallback: false, key: '../bad', type: 'finding', level: 'watch', source: 's', ttlSeconds: 1, data: { title: `leaked ${TOKEN}`, category: 'security' } });
  assert.equal(cleaned.key, 'fact');
  assert.ok(!JSON.stringify(cleaned).includes(TOKEN));
});

test('Stack lot 10: Vercel deploys and Supabase migrations as changes for the time line', async () => {
  const sha = 'abc1234def5678abc1234def5678abc1234def56';
  const f = fetcher([
    [/\/v2\/user/, { user: { plan: 'hobby' } }],
    [/\/v6\/deployments/, { deployments: [
      { uid: 'dpl_8f3a1c9', name: 'lilaos-web', projectId: 'prj_web', url: 'lilaos-web-x.vercel.app', created: NOW - 3_600_000, readyState: 'READY', meta: { githubCommitSha: sha, githubCommitMessage: 'Add the PDF export\n\nLong body' } },
      { uid: 'dpl_2', name: 'lilaos-web', created: NOW - 60_000, state: 'ERROR', meta: {} },
      { uid: 'bad uid!', created: NOW },
      { uid: 'dpl_3', name: 'x', url: 'javascript:alert(1)' },
    ] }],
  ]);
  const facts = await vercel.check({ token: 't' }, ctx({ fetcher: f }));
  const deploys = facts.filter((x) => x.type === 'change');
  assert.equal(deploys.length, 2, 'no uid or no date: skipped');
  assert.deepEqual(deploys[0].match, ['prj_web', 'lilaos-web']);
  assert.deepEqual(deploys[0].data, { what: 'deploy', ref: 'abc1234', title: 'Add the PDF export', commit: sha, at: NOW - 3_600_000, url: 'https://lilaos-web-x.vercel.app', state: 'READY' });
  assert.equal(deploys[1].data.ref, '2', 'no commit: the deploy id');
  assert.equal(deploys[1].data.state, 'ERROR');
  assert.ok(f.calls.some((u) => u.includes('/v6/deployments?target=production')));
  assert.equal(vercelDeployFacts([{ uid: 'dpl_4', created: 1, url: 'evil.com/path?x' }])[0].data.url, null, 'only a bare host becomes a link');

  assert.equal(migrationTime('20261126120000'), Date.UTC(2026, 10, 26, 12));
  assert.equal(migrationTime('0042'), null);
  const migrations = supabaseMigrationFacts(['ref1', 'lilaos'], [{ version: '20261126120000', name: 'quotes_table' }, { version: '20261120090000', name: 'init' }, { version: 'abc' }]);
  assert.deepEqual(migrations.map((m) => m.key), ['migration:20261120090000', 'migration:20261126120000'], 'oldest first, bad versions out');
  assert.deepEqual(migrations[1].data, { what: 'migration', ref: '20261126120000', title: 'quotes_table', at: Date.UTC(2026, 10, 26, 12) });
  assert.equal(supabaseMigrationFacts([], { message: 'no' }).length, 0);
  assert.equal(String(cleanFact({ ...deploys[0], data: { ...deploys[0].data, title: 'x'.repeat(400) } }).data.title).length, 200);
});
