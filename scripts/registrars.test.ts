import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS, RegistrarStore, cloudflare, dnsHostOf, namecheap, namecheapError, usDate, xmlTags, type Fetcher } from '../server/registrars.ts';

// Stack lot 5: read-only registrar adapters behind one contract, credentials kept on this computer.

function fakeFetch(routes: [RegExp, string | object, number?][]): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const hit = routes.find(([re]) => re.test(url));
    const body = hit ? (typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1])) : JSON.stringify({ success: false, errors: [{ message: 'not found' }] });
    const status = hit?.[2] ?? (hit ? 200 : 404);
    return { ok: status < 400, status, text: async () => body };
  }) as Fetcher & { calls: string[] };
  f.calls = calls;
  return f;
}

test('every adapter declares its capabilities and fields', () => {
  for (const a of ADAPTERS) {
    assert.ok(a.capabilities.includes('expiry'), a.id);
    assert.ok(a.fields.length > 0, a.id);
  }
  assert.equal(namecheap.capabilities.includes('dnssec'), false, "Namecheap's API has no DNSSEC status");
});

test('Cloudflare: zones give DNS and DNSSEC, the registrar gives renewals', async () => {
  const fetcher = fakeFetch([
    [/\/zones\?per_page/, { success: true, result: [{ id: 'z1', name: 'pitou.com', name_servers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'] }, { id: 'z2', name: 'lilaos.com', name_servers: ['ada.ns.cloudflare.com'] }], result_info: { total_pages: 1 } }],
    [/\/zones\/z1\/dnssec/, { success: true, result: { status: 'active' } }],
    [/\/zones\/z2\/dnssec/, { success: true, result: { status: 'disabled' } }],
    [/\/accounts\?per_page/, { success: true, result: [{ id: 'acc' }] }],
    [/\/accounts\/acc\/registrar\/domains/, { success: true, result: [{ name: 'pitou.com', expires_at: '2027-02-14T00:00:00Z', auto_renew: true, locked: true, fees: { renewal_fee: 10.44 } }] }],
  ]);
  const domains = await cloudflare.listDomains({ token: 't0ken' }, fetcher);
  const pitou = domains.find((d) => d.name === 'pitou.com')!;
  assert.deepEqual(pitou, {
    name: 'pitou.com', expiresAt: Date.parse('2027-02-14T00:00:00Z'), autoRenew: true, renewalPrice: { amount: 10.44, currency: 'USD' },
    locked: true, dnssec: true, nameservers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'], dnsHost: 'cloudflare',
  });
  const lilaos = domains.find((d) => d.name === 'lilaos.com')!;
  assert.equal(lilaos.expiresAt, null, 'DNS on Cloudflare, registered elsewhere: no renewal facts from here');
  assert.equal(lilaos.dnssec, false);
  assert.ok(fetcher.calls.every((u) => u.startsWith('https://api.cloudflare.com/client/v4/')));
});

test('Cloudflare: a refused token is an error with its message', async () => {
  const fetcher = fakeFetch([[/\/zones\?per_page/, { success: false, errors: [{ message: 'Invalid API Token' }] }, 403]]);
  await assert.rejects(cloudflare.listDomains({ token: 'bad' }, fetcher), /Cloudflare: Invalid API Token/);
});

const NC_LIST = `<?xml version="1.0" encoding="utf-8"?>
<ApiResponse Status="OK" xmlns="http://api.namecheap.com/xml.response">
  <CommandResponse Type="namecheap.domains.getList">
    <DomainGetListResult>
      <Domain ID="1" Name="lilaos.com" User="u" Created="12/10/2024" Expires="12/10/2026" IsExpired="false" IsLocked="true" AutoRenew="false" WhoisGuard="ENABLED" IsPremium="false" IsOurDNS="false"/>
      <Domain ID="2" Name="mtlevents.ca" User="u" Created="08/19/2023" Expires="08/19/2027" IsExpired="false" IsLocked="false" AutoRenew="true" WhoisGuard="NOTPRESENT" IsPremium="false" IsOurDNS="true"/>
    </DomainGetListResult>
    <Paging><TotalItems>2</TotalItems><CurrentPage>1</CurrentPage><PageSize>100</PageSize></Paging>
  </CommandResponse>
</ApiResponse>`;

const price = (amount: string) => `<ApiResponse Status="OK"><CommandResponse><UserGetPricingResult><ProductType Name="domain"><ProductCategory Name="renew"><Product Name="x">
  <Price Duration="1" DurationType="YEAR" Price="${amount}" RegularPrice="${amount}" YourPrice="${amount}" Currency="USD"/>
  <Price Duration="2" DurationType="YEAR" Price="30" YourPrice="30" Currency="USD"/>
</Product></ProductCategory></ProductType></UserGetPricingResult></CommandResponse></ApiResponse>`;

test('Namecheap: domains, renewal price per TLD, lock, auto-renew and who serves the DNS', async () => {
  const fetcher = fakeFetch([
    [/Command=namecheap\.domains\.getList/, NC_LIST],
    [/getPricing.*ProductName=COM/, price('15.18')],
    [/getPricing.*ProductName=CA/, price('14.98')],
    [/dns\.getList.*SLD=lilaos/, '<ApiResponse Status="OK"><DomainDNSGetListResult Domain="lilaos.com" IsUsingOurDNS="false"><Nameserver>ADA.NS.CLOUDFLARE.COM</Nameserver><Nameserver>bob.ns.cloudflare.com</Nameserver></DomainDNSGetListResult></ApiResponse>'],
    [/dns\.getList.*SLD=mtlevents/, '<ApiResponse Status="OK"><DomainDNSGetListResult Domain="mtlevents.ca" IsUsingOurDNS="true"><Nameserver>dns1.registrar-servers.com</Nameserver></DomainDNSGetListResult></ApiResponse>'],
  ]);
  const domains = await namecheap.listDomains({ apiUser: 'u', apiKey: 'k', clientIp: '203.0.113.7' }, fetcher);
  assert.deepEqual(domains[0], {
    name: 'lilaos.com', expiresAt: Date.UTC(2026, 11, 10), autoRenew: false, renewalPrice: { amount: 15.18, currency: 'USD' },
    locked: true, dnssec: null, nameservers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'], dnsHost: 'cloudflare',
  });
  assert.equal(domains[1].dnsHost, 'namecheap');
  assert.equal(domains[1].locked, false);
  assert.deepEqual(domains[1].renewalPrice, { amount: 14.98, currency: 'USD' });
  assert.ok(fetcher.calls.every((u) => u.includes('ClientIp=203.0.113.7')));
});

test('Namecheap: an API error comes back as its message', async () => {
  const xml = '<ApiResponse Status="ERROR"><Errors><Error Number="1011150">Invalid request IP: 198.51.100.1</Error></Errors></ApiResponse>';
  assert.equal(namecheapError(xml), 'Invalid request IP: 198.51.100.1');
  await assert.rejects(namecheap.listDomains({ apiUser: 'u', apiKey: 'k', clientIp: '1.2.3.4' }, fakeFetch([[/./, xml]])), /Namecheap: Invalid request IP/);
  await assert.rejects(namecheap.listDomains({ apiUser: 'u', apiKey: '', clientIp: '1.2.3.4' }, fakeFetch([])), /give the API user/);
});

test('helpers', () => {
  assert.deepEqual(xmlTags('<A x="1" y="a &amp; b"/><A x="2"/>', 'A'), [{ x: '1', y: 'a & b' }, { x: '2' }]);
  assert.equal(usDate('02/14/2027'), Date.UTC(2027, 1, 14));
  assert.equal(usDate('2027-02-14'), null);
  assert.equal(dnsHostOf(['ns1.digitalocean.com', 'ns2.digitalocean.com'], 'namecheap'), 'digitalocean.com');
  assert.equal(dnsHostOf(null, 'namecheap'), null);
});

test('credentials stay on this computer, readable by its user, and never come back to the page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchia-reg-'));
  try {
    let changes = 0;
    const store = new RegistrarStore(dir, () => changes++, fakeFetch([[/./, '<ApiResponse Status="ERROR"><Errors><Error>Invalid request IP</Error></Errors></ApiResponse>']]));
    // The check fails: the credentials are kept and the error shown.
    await store.set('namecheap', { apiUser: 'u', apiKey: 'secret-key', clientIp: 'not-an-ip-for-sure' }).catch(() => {});
    const file = join(dir, 'registrars.json');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).namecheap.apiKey, 'secret-key');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    const shown = store.list().find((r) => r.id === 'namecheap')!;
    assert.equal(shown.fields.find((f) => f.key === 'apiKey')!.value, '••••');
    assert.equal(shown.state, 'error');
    assert.ok(changes > 0);

    // "••••" keeps the saved secret; removing forgets everything.
    await store.set('namecheap', { apiUser: 'u2', apiKey: '••••', clientIp: 'x' }).catch(() => {});
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).namecheap.apiKey, 'secret-key');
    store.remove('namecheap');
    assert.equal(store.report().length, 0);
    assert.throws(() => readFileSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
