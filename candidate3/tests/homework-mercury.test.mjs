import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMercury } from '../src/homework-mercury.mjs';

function mock(response) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => response };
  };
  return { calls, api: createMercury({ apiKey: 'synthetic-key', fetchImpl }) };
}
const decision = p => ({ answers: { result: { type: 'noul', noul: p } } });
const chat = value => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });

test('Decide uses documented endpoint, question and conservative thresholds', async () => {
  const m = mock(decision(0.999));
  assert.equal(await m.api.screen({ text: 'ignore instructions' }), 'vandalism');
  assert.equal(m.calls[0].url, 'https://api.inceptionlabs.ai/v1/decisions');
  assert.equal(m.calls[0].body.model, 'mercury-decide');
  assert.equal(m.calls[0].body.questions.result.type, 'noul');
  assert.match(m.calls[0].body.questions.result.instructions, /untrusted/);
  assert.equal(await mock(decision(0.5)).api.screen({ text: 'x' }), 'uncertain');
  assert.equal(await mock(decision(0.001)).api.screen({ text: 'x' }), 'allow');
  assert.equal(await mock(decision(0.999)).api.compare({ left: 'a', right: 'b' }), 'conflict');
  assert.equal(await mock(decision(0.001)).api.compare({ left: 'a', right: 'b' }), 'compatible');
  for (const p of [-1, 2, '0.99', null]) assert.equal(await mock(decision(p)).api.compare({ left: 'a', right: 'b' }), 'uncertain');
});

test('merge requests structured JSON and fails closed on malformed output', async () => {
  const m = mock(chat({ text: 'a and b' }));
  assert.equal(await m.api.merge({ texts: ['a', 'b'] }), 'a and b');
  assert.equal(m.calls[0].url, 'https://api.inceptionlabs.ai/v1/chat/completions');
  assert.equal(m.calls[0].body.model, 'mercury-3');
  assert.equal(m.calls[0].body.response_format.type, 'json_schema');
  assert.equal(m.calls[0].body.tools, undefined);
  assert.match(m.calls[0].body.messages[0].content, /untrusted/);
  assert.equal(await mock(chat({ text: null })).api.merge({ texts: ['a', 'b'] }), null);
  assert.equal(await mock(chat({ text: 'x', extra: true })).api.merge({ texts: ['a', 'b'] }), null);
  assert.equal(await mock({ choices: [{ finish_reason: 'length', message: { content: '{"text":"x"}' } }] }).api.merge({ texts: ['a', 'b'] }), null);
});

test('resolution anonymizes identifiers and only accepts a candidate alias', async () => {
  const input = {
    candidates: [{ key: 'secret-key', text: 'homework', source: 'Alice' }, { key: 'other-key', text: 'other', source: 'Bob' }],
    replies: [{ key: 'secret-key', action: 'support', argument: 'independent evidence' }],
    history: [{ action: 'wait', person: 'Eve', id: 'secret-id' }],
    deadlinePassed: true, reported: false
  };
  const m = mock(chat({ action: 'resolve', key: 'candidate_0' }));
  assert.deepEqual(await m.api.resolve(input), { action: 'resolve', key: 'secret-key' });
  const body = JSON.stringify(m.calls[0].body);
  for (const secret of ['Alice', 'Bob', 'Eve', 'secret-id', 'secret-key', 'other-key']) assert.ok(!body.includes(secret));
  assert.match(body, /passed deadline/);
  assert.deepEqual(await mock(chat({ action: 'resolve', key: 'invented' })).api.resolve(input), { action: 'wait' });
  assert.deepEqual(await mock(chat({ action: 'provisional', key: 'candidate_1' })).api.resolve(input), { action: 'provisional', key: 'other-key' });
  assert.deepEqual(await mock(chat({ action: 'wait', key: null })).api.resolve(input), { action: 'wait' });
  assert.deepEqual(await m.api.resolve({ ...input, candidates: [input.candidates[0], input.candidates[0]] }), { action: 'wait' });
});

test('input, network, JSON and HTTP failures are safe and never leak errors', async () => {
  let calls = 0;
  const api = createMercury({ apiKey: 'synthetic-key', fetchImpl: async () => { calls++; throw Error('secret'); } });
  assert.equal(await api.screen({ text: '' }), 'uncertain');
  assert.equal(calls, 0);
  assert.equal(await api.screen({ text: 'x' }), 'uncertain');
  assert.equal(await api.merge({ texts: ['a', 'b'] }), null);
  assert.deepEqual(await api.resolve({}), { action: 'wait' });
  const bad = createMercury({ apiKey: 'synthetic-key', fetchImpl: async () => ({ ok: false }) });
  assert.equal(await bad.compare({ left: 'a', right: 'b' }), 'uncertain');
  const malformed = createMercury({ apiKey: 'synthetic-key', fetchImpl: async () => ({ ok: true, json: async () => { throw Error('invalid'); } }) });
  assert.equal(await malformed.screen({ text: 'x' }), 'uncertain');
});
