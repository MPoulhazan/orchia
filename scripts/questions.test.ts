import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answersFor, readQuestions } from '../server/questions.ts';

const input = {
  questions: [
    { question: 'Which expiry for refresh tokens?', header: 'Expiry', multiSelect: false, options: [{ label: '30 days', description: 'Recommended' }, { label: '7 days' }, { label: '90 days' }] },
    { question: 'Which checks?', header: 'Checks', multiSelect: true, options: [{ label: 'Tests' }, { label: 'Types' }, { label: 'Lint' }] },
  ],
};

test('questions are read with their options; an odd shape is refused', () => {
  const qs = readQuestions(input)!;
  assert.equal(qs.length, 2);
  assert.deepEqual(qs[0].options.map((o) => o.label), ['30 days', '7 days', '90 days']);
  assert.equal(qs[0].options[0].description, 'Recommended');
  assert.equal(qs[1].multiSelect, true);
  assert.equal(readQuestions({}), null);
  assert.equal(readQuestions({ questions: [{ question: 'Only one option?', options: [{ label: 'Yes' }] }] }), null);
  assert.equal(readQuestions({ questions: [{ question: 'Twice?', options: [{ label: 'A' }, { label: 'A' }] }] }), null);
  const same = { question: 'Same?', options: [{ label: 'A' }, { label: 'B' }] };
  assert.equal(readQuestions({ questions: [same, same] }), null);
});

test('answers are Claude Code\'s shape: question text to label, several joined in Claude\'s order', () => {
  const qs = readQuestions(input)!;
  const r = answersFor(qs, { 'Which expiry for refresh tokens?': ['30 days'], 'Which checks?': ['Lint', 'Tests'] });
  assert.deepEqual(r, { answers: { 'Which expiry for refresh tokens?': '30 days', 'Which checks?': 'Tests, Lint' } });
});

test('only the options Claude offered, one per single-choice question, every question answered', () => {
  const qs = readQuestions(input)!;
  const both = (expiry: unknown, checks: unknown = ['Tests']) => answersFor(qs, { 'Which expiry for refresh tokens?': expiry, 'Which checks?': checks });
  assert.match((both(['1 year']) as { error: string }).error, /Only the options Claude offered/);
  assert.match((both(['30 days', '7 days']) as { error: string }).error, /takes one answer/);
  assert.match((both([]) as { error: string }).error, /has no answer/);
  assert.match((both('30 days') as { error: string }).error, /has no answer/);
  assert.match((answersFor(qs, { 'Which expiry for refresh tokens?': ['30 days'] }) as { error: string }).error, /has no answer/);
  assert.equal('error' in answersFor(qs, { 'Which expiry for refresh tokens?': ['30 days'], 'Which checks?': ['Tests'], extra: ['x'] }), true);
});
