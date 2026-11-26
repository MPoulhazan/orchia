import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { findProject } from '../server/handoff.ts';
import type { Project } from '../server/projects.ts';

const root = process.platform === 'win32' ? 'C:\\dev' : '/dev';
const project = (id: string, name: string, folder: string): Project => ({ id, name, path: join(root, folder), addedAt: 0 });
const list = [project('p1', 'Petite Copro', 'petite-copro'), project('p2', 'Lilaos', 'Lilaos'), project('p3', 'Orchia', 'orchia')];
const found = (q: string) => {
  const r = findProject(list, q);
  return 'project' in r ? r.project.id : r.error;
};

test('a project is found by name, folder name, looser spelling, path or id', () => {
  assert.equal(found('Petite Copro'), 'p1');
  assert.equal(found('petite-copro'), 'p1');
  assert.equal(found('petite copro'), 'p1');
  assert.equal(found('PetiteCopro'), 'p1');
  assert.equal(found(join(root, 'petite-copro')), 'p1');
  assert.equal(found('p2'), 'p2');
  assert.equal(found('lilaos'), 'p2');
});

test('an unknown or ambiguous project names the choices instead of guessing', () => {
  assert.match(found('Copro'), /No project "Copro".*"Petite Copro".*add it in Orchia/);
  const twins = [project('a', 'site', 'one'), project('b', 'Site', 'two')];
  const r = findProject(twins, 'site');
  assert.ok('error' in r && /several projects/.test(r.error));
  assert.ok('error' in findProject(list, '  '));
});

test('the MCP server lists its tools and calls Orchia back with the session token', async () => {
  const seen: { path: string; auth: string; session: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: String(req.headers.authorization), session: String(req.headers['x-orchia-session']), body });
      if (req.url === '/api/agent/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ sessionId: 's9', name: 'Session 2', project: 'Petite Copro', copy: null }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'No session with this id was started from here' }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  const script = fileURLToPath(new URL('../server/plugin/mcp/orchia.mjs', import.meta.url));
  const child = spawn(process.execPath, [script], { env: { ...process.env, ORCHIA_SESSION_ID: 'from-1', ORCHIA_TOKEN: 'secret', ORCHIA_PORT: String(port) } });
  const replies = new Map<number, any>();
  const waiters = new Map<number, (v: any) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiters.get(msg.id)?.(msg);
    replies.set(msg.id, msg);
  });
  let n = 0;
  const call = (method: string, params?: unknown) =>
    new Promise<any>((done) => {
      const id = ++n;
      waiters.set(id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'orchia');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = await call('tools/list');
    assert.deepEqual(tools.result.tools.map((t: any) => t.name), ['list_projects', 'start_session', 'session_status']);

    const started = await call('tools/call', { name: 'start_session', arguments: { project: 'petite copro', prompt: 'Check the redirects' } });
    assert.equal(started.result.isError, undefined);
    assert.match(started.result.content[0].text, /"sessionId": "s9"/);
    assert.deepEqual(seen[0], { path: '/api/agent/sessions', auth: 'Bearer secret', session: 'from-1', body: JSON.stringify({ project: 'petite copro', prompt: 'Check the redirects' }) });

    const status = await call('tools/call', { name: 'session_status', arguments: { sessionId: 'nope' } });
    assert.equal(status.result.isError, true);
    assert.match(status.result.content[0].text, /No session with this id/);
  } finally {
    child.kill();
    server.close();
  }
});
