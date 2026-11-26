// Orchia's MCP server, loaded by the plugin in the Claude Code sessions Orchia starts.
// It lets Claude hand work to another project as a real Orchia session (with its
// own card, Needs you, changes and merge) instead of a subagent nobody can follow.
//
// Speaks MCP over stdio (one JSON-RPC message per line) with no dependency, and
// calls Orchia back on localhost with this session's own token.
// Env: ORCHIA_SESSION_ID, ORCHIA_TOKEN, ORCHIA_PORT (set on claude by Orchia).

import { createInterface } from 'node:readline';

const PROTOCOL = '2025-06-18';
const { ORCHIA_SESSION_ID: sessionId = '', ORCHIA_TOKEN: token = '', ORCHIA_PORT: port = '' } = process.env;

const TOOLS = [
  {
    name: 'list_projects',
    description: 'List the projects in Orchia (name and folder), to pick the one for start_session.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'start_session',
    description:
      'Start a Claude Code session in another Orchia project and give it a prompt. Use it instead of a subagent (Task/Agent) ' +
      'when the work belongs to another project or folder than this one: the user then follows it in Orchia, answers its ' +
      'questions there, and reviews its changes. It works in its own copy (git worktree) when another session is busy there. ' +
      'The new session has not seen this conversation: the prompt must say everything it needs (goal, files, how to tell it is done). ' +
      'It returns at once; check on it later with session_status.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'The project: its name in Orchia, its folder name, or its folder path.' },
        prompt: { type: 'string', description: 'What the new session should do, self-contained.' },
      },
      required: ['project', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_status',
    description: 'Where a session started with start_session is: working, waiting for the user, or done, and what its last turn said.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: 'The sessionId start_session returned.' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
];

async function orchia(method, path, body) {
  if (!sessionId || !token || !port) throw new Error('This session was not started by Orchia, so it cannot reach it.');
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-orchia-session': sessionId, authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new Error('Orchia is not answering. Is it still running?');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `Orchia answered ${res.status}`);
  return data;
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'list_projects':
      return orchia('GET', '/api/agent/projects');
    case 'start_session': {
      const started = await orchia('POST', '/api/agent/sessions', { project: args.project, prompt: args.prompt });
      return {
        ...started,
        note: `Started "${started.name}" in ${started.project}${started.copy ? ` (own copy, branch ${started.copy.branch})` : ''}. The user follows it in Orchia; the prompt goes as soon as Claude is ready there.`,
      };
    }
    case 'session_status':
      return orchia('GET', `/api/agent/sessions/${encodeURIComponent(String(args.sessionId ?? ''))}`);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (initialized, cancelled) need no answer
  switch (method) {
    case 'initialize':
      return send({
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'orchia', version: '0.1.0' },
          instructions:
            'When work belongs to another project than the one this session is in, start an Orchia session there with start_session rather than a subagent, so the user can follow it.',
        },
      });
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      return send({ id, result: { tools: TOOLS } });
    case 'tools/call':
      try {
        const result = await callTool(params?.name, params?.arguments);
        return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } });
      } catch (err) {
        return send({ id, result: { isError: true, content: [{ type: 'text', text: err.message }] } });
      }
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error' } });
  }
  handle(msg).catch((err) => send({ id: msg.id ?? null, error: { code: -32603, message: err.message } }));
});
