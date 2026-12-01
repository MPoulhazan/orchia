import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STACK_FILE, StackInventories, cleanInventory, discoveryPrompt } from '../server/stackDiscovery.ts';

// Stack lot 2: what leaves this computer from Claude's .orchia/stack.json is what Orchia Cloud
// takes, a mistake drops one component and never the whole inventory, and a secret never leaves.

const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

test('components the cloud would refuse are dropped one by one, the rest is kept', () => {
  const inv = cleanInventory(
    {
      components: [
        { key: 'hosting:vercel', kind: 'hosting', provider: 'Vercel', name: 'Web', confidence: 'discovered', consoleUrl: 'https://vercel.com/x' },
        { key: 'database:supabase', kind: 'database', provider: 'supabase', name: 'Postgres', plan: 'pro', region: 'ca-central-1', confidence: 'nope' },
        { key: 'database:supabase', kind: 'database', provider: 'supabase', name: 'Again' },
        { key: '../escape', kind: 'database', provider: 'x', name: 'Bad key' },
        { key: 'thing', kind: 'spaceship', provider: 'x', name: 'Bad kind' },
        { key: 'noname', kind: 'email', provider: 'resend' },
        { key: 'mail', kind: 'email', provider: 'resend', name: 'Email', consoleUrl: 'http://not-https.example' },
      ],
      dependencies: [
        { from: 'hosting:vercel', to: 'database:supabase' },
        { from: 'hosting:vercel', to: 'database:supabase' },
        { from: 'hosting:vercel', to: 'thing' },
        { from: 'mail', to: 'mail' },
      ],
    },
    'Lilaos',
    1234.6,
  );
  assert.ok(inv);
  assert.equal(inv.project, 'Lilaos');
  assert.equal(inv.discoveredAt, 1235);
  assert.deepEqual(inv.components.map((c) => c.key), ['hosting:vercel', 'database:supabase', 'mail']);
  assert.equal(inv.components[0].provider, 'vercel', 'providers are lowercase');
  assert.equal(inv.components[1].confidence, 'declared', 'an unknown confidence is the weakest');
  assert.equal(inv.components[2].consoleUrl, null, 'only https links');
  assert.deepEqual(inv.dependencies, [{ from: 'hosting:vercel', to: 'database:supabase' }]);
});

test('a secret Claude copied by mistake never leaves', () => {
  const inv = cleanInventory(
    {
      components: [
        { key: 'ci:github', kind: 'ci', provider: 'github', name: `CI with ${TOKEN}`, externalId: TOKEN, consoleUrl: `https://github.com/x?token=${TOKEN}` },
        { key: TOKEN, kind: 'repo', provider: 'github', name: 'Repo' },
      ],
    },
    'p',
    1,
  );
  const sent = JSON.stringify(inv);
  assert.ok(!sent.includes(TOKEN), sent);
  assert.equal(inv?.components.length, 1);
  assert.equal(inv?.components[0].consoleUrl, null);
});

test('a file without a component list is no inventory', () => {
  assert.equal(cleanInventory(null, 'p', 1), null);
  assert.equal(cleanInventory({ components: 'x' }, 'p', 1), null);
  assert.deepEqual(cleanInventory({ components: [] }, 'p', 1)?.components, []);
});

test('the inventories are read from each project, again only when a file changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchia-stack-'));
  try {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(join(a, '.orchia'), { recursive: true });
    mkdirSync(join(b, '.orchia'), { recursive: true });
    mkdirSync(join(dir, 'c'));
    writeFileSync(join(a, STACK_FILE), JSON.stringify({ components: [{ key: 'web', kind: 'hosting', provider: 'vercel', name: 'Web' }] }));
    writeFileSync(join(b, STACK_FILE), '{ half written');
    const projects = [{ name: 'A', path: a }, { name: 'B', path: b }, { name: 'C', path: join(dir, 'c') }];

    const store = new StackInventories();
    assert.equal(await store.refresh(projects), true);
    assert.deepEqual(store.get().map((s) => s.project), ['A'], 'B is not JSON yet, C has no file');
    assert.equal(await store.refresh(projects), false, 'nothing moved');

    writeFileSync(join(b, STACK_FILE), JSON.stringify({ components: [{ key: 'db', kind: 'database', provider: 'neon', name: 'DB' }] }));
    const later = new Date(Date.now() + 5000);
    utimesSync(join(b, STACK_FILE), later, later);
    assert.equal(await store.refresh(projects), true);
    assert.deepEqual(store.get().map((s) => s.project), ['A', 'B']);
    assert.equal(store.get()[1].discoveredAt, Math.round(later.getTime()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the discovery prompt asks for the shape the cloud takes and forbids secrets and changes', () => {
  const prompt = discoveryPrompt();
  assert.match(prompt, /\.orchia\/stack\.json/);
  assert.match(prompt, /never open \.env files/);
  assert.match(prompt, /Never call a tool that changes anything/);
  assert.match(prompt, /hosting, compute, database/);
});
