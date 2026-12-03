import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundedText, generate } from '../src/providers.ts';
import { excerpt, findings } from '../src/ci-failure.ts';
import { id, plain } from '../src/github.ts';
import { labels } from '../src/review.ts';

const input = { model: 'example/model', key: 'test-key', prompt: 'Hello' };
const completion = (text: string, more = {}, finish = 'stop') => Response.json({
  choices: [{ message: { content: text }, finish_reason: finish }], ...more,
});

test('Gateway requests Flex without retry and does not infer the served tier', async () => {
  let calls = 0;
  const reply = await generate(input, async (url, options) => {
    calls++;
    assert.equal(url, 'https://ai-gateway.vercel.sh/v1/chat/completions');
    assert.equal(options?.redirect, 'error');
    assert.deepEqual(JSON.parse(String(options?.body)).providerOptions, { gateway: { serviceTier: 'flex' } });
    return completion('Hello');
  });
  assert.equal(calls, 1);
  assert.equal(reply.requested, 'flex');
  assert.equal(reply.applied, 'unknown');
  assert.equal((await generate(input, async () => completion('ok', { service_tier: 'flex' }))).applied, 'flex');
  await assert.rejects(generate(input, async () => { calls++; return new Response('', { status: 429 }); }), /429/);
  assert.equal(calls, 2);
});

test('alternate provider has a fixed URL and does not receive Gateway options', async () => {
  await generate({ ...input, provider: 'openrouter' }, async (url, options) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(JSON.parse(String(options?.body)).providerOptions, undefined);
    return completion('Hello');
  });
  await assert.rejects(generate({ ...input, provider: 'https://example.com' }), /Unknown provider/);
});

test('rejects invalid JSON, incomplete responses, and oversized bodies', async () => {
  await assert.rejects(generate({ ...input, schema: { type: 'object' } }, async () => completion('nope')), SyntaxError);
  await assert.rejects(generate(input, async () => completion('truncated', {}, 'length')), /incomplete/);
  await assert.rejects(boundedText(new Response('éé'), 3), /download limit/);
});

test('log excerpts are relevant, bounded and redact common secrets', () => {
  const rows = excerpt(['line', ' '.repeat(600), 'ERROR token=do-not-send', 'https://example.com/?secret=private',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'line', 'unrelated'].join('\n'), '42');
  assert.deepEqual(rows.map(row => row.ref), ['J42:L1', 'J42:L2', 'J42:L3', 'J42:L4', 'J42:L5']);
  assert.equal(rows[1].line.length, 480);
  assert.equal(rows[2].line, 'ERROR [REDACTED]');
  assert.equal(rows[3].line, '[URL REDACTED]');
  assert.equal(rows[4].line, '[REDACTED]');
  assert.deepEqual(excerpt('ERROR\n-----BEGIN PRIVATE KEY-----\naaaa', '1'), []);
  assert.deepEqual(excerpt('all good', '1'), []);
});

test('rejects invented citations, unsafe IDs, and labels outside the allowlist', () => {
  const row = { observed: 'error', likelyCause: 'unknown', evidence: ['J42:L1'], nextCheck: 'Check settings.' };
  assert.match(findings({ findings: [row] }, new Set(['J42:L1'])), /Evidence: J42:L1/);
  assert.throws(() => findings({ findings: [row] }, new Set()), /Invalid evidence/);
  assert.deepEqual(labels({ labels: ['bug', 'bug'] }, ['bug']), ['bug']);
  assert.throws(() => labels({ labels: ['deploy'] }, ['bug']), /Invalid labels/);
  assert.throws(() => id('../jobs'), /Invalid GitHub ID/);
  assert.equal(plain('</pre>@org'), '&#60;/pre&#62;&#64;org');
});
