import test from 'node:test';
import assert from 'node:assert/strict';
import { lastRemoteUrl } from '../server/remoteControlUrl.ts';

// The Remote Control link, read from the bridge_status lines Claude Code writes in its transcript.

const line = (url: string, timestamp = '2026-11-30T15:00:00.000Z') =>
  JSON.stringify({ type: 'system', subtype: 'bridge_status', content: `/remote-control is active · Continue here, on your phone, or at ${url}`, url, timestamp });

test('the last link wins, with when it was written', () => {
  const text = [
    line('https://claude.ai/code/session_015gR5LDaaaaaaaaaaaaaaaa', '2026-11-30T14:00:00.000Z'),
    JSON.stringify({ type: 'user', message: 'hi' }),
    line('https://claude.ai/code/session_015gR5LDkri3hEWc1XVZKKrd'),
  ].join('\n');
  assert.deepEqual(lastRemoteUrl(text), { url: 'https://claude.ai/code/session_015gR5LDkri3hEWc1XVZKKrd', at: Date.parse('2026-11-30T15:00:00.000Z') });
});

test('no bridge_status line, no link', () => {
  assert.equal(lastRemoteUrl(JSON.stringify({ type: 'user', message: 'see https://claude.ai/code/session_015gR5LDkri3hEWc1XVZKKrd' })), null);
});

test('a link of another shape is ignored, and so is a cut line', () => {
  const text = [line('https://evil.example/code/session_015gR5LDkri3hEWc1XVZKKrd'), line('javascript:alert(1)'), '{"subtype":"bridge_status","url":"https://cla'].join('\n');
  assert.equal(lastRemoteUrl(text), null);
});
