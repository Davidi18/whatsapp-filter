const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createOutboundGuard } = require('../services/outboundGuard');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-outbound-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let time = 100000;
  const options = { filePath: path.join(directory, 'outbound.json'), now: () => time, minIntervalMs: 10000 };
  const guard = createOutboundGuard(options);
  await guard.load();
  return { guard, options, advance: milliseconds => { time += milliseconds; } };
}
const request = { accountId: 'secondary', requestId: 'request-0001', to: '15551234567', message: 'Private message body' };
const validate = () => {};

test('concurrent repeats send once; a different request cannot queue behind it', async t => {
  const { guard } = await fixture(t);
  let resolveSend;
  let started;
  const sending = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const send = () => { calls++; started(); return new Promise(resolve => { resolveSend = resolve; }); };
  const first = guard.run(request, validate, send);
  const repeated = guard.run(request, validate, send);
  await sending;
  await assert.rejects(guard.run({ ...request, message: 'Different' }, validate, send), { code: 'REQUEST_ID_CONFLICT' });
  await assert.rejects(guard.run({ ...request, requestId: 'request-0002' }, validate, send), { code: 'SEND_IN_PROGRESS' });
  resolveSend({ key: { id: 'wa-message-1' } });
  assert.deepEqual(await first, await repeated);
  assert.equal(calls, 1);
});

test('successful request replays after restart; cooldown survives and is per account', async t => {
  const { guard, options, advance } = await fixture(t);
  let calls = 0;
  const send = async () => { calls++; return { key: { id: 'wa-message-2' } }; };
  await guard.run(request, validate, send);
  const restored = createOutboundGuard(options);
  await restored.load();
  assert.deepEqual(await restored.run(request, validate, send), { key: { id: 'wa-message-2' }, replayed: true });
  assert.equal(calls, 1);
  await assert.rejects(restored.run({ ...request, requestId: 'request-0002' }, validate, send), { status: 429, retryAfterSeconds: 10 });
  await restored.run({ ...request, accountId: 'primary' }, validate, send);
  advance(10000);
  await restored.run({ ...request, requestId: 'request-0002' }, validate, send);
  assert.equal(calls, 3);
  const saved = await fs.readFile(options.filePath, 'utf8');
  assert.equal(saved.includes(request.message), false);
  assert.equal(saved.includes(request.to), false);
});

test('unknown send outcome is persisted and never retried under the same request ID', async t => {
  const { guard, options } = await fixture(t);
  let calls = 0;
  const send = async () => { calls++; throw new Error('Connection lost after handoff'); };
  await assert.rejects(guard.run(request, validate, send), { code: 'SEND_UNCERTAIN', status: 502 });
  const restored = createOutboundGuard(options);
  await restored.load();
  await assert.rejects(restored.run(request, validate, send), { code: 'SEND_UNCERTAIN', status: 409 });
  assert.equal(calls, 1);
});

test('crash with pending intent blocks replay and corrupt journals fail closed', async t => {
  const { guard, options } = await fixture(t);
  await guard.run(request, validate, async () => ({ key: { id: 'wa-message-3' } }));
  const journal = JSON.parse(await fs.readFile(options.filePath, 'utf8'));
  journal['secondary:request-0001'].state = 'pending';
  await fs.writeFile(options.filePath, JSON.stringify(journal));
  const restored = createOutboundGuard(options);
  await restored.load();
  await assert.rejects(restored.run(request, validate, () => assert.fail('must not send')), { code: 'SEND_UNCERTAIN' });
  await fs.writeFile(options.filePath, '{broken');
  await assert.rejects(restored.load());
});

test('permission is rechecked after reservation and failed writes prevent handoff', async t => {
  const { guard } = await fixture(t);
  await assert.rejects(guard.run(request, () => { throw Object.assign(new Error('Disabled'), { status: 403 }); }, () => assert.fail('must not send')), { status: 403 });
  // The rejected request never reached WhatsApp and can be retried after re-enabling.
  assert.equal((await guard.run(request, validate, async () => ({ key: { id: 'now-enabled' } })) ).key.id, 'now-enabled');
  const broken = createOutboundGuard({ filePath: '/dev/null/not-a-directory/journal.json' });
  await assert.rejects(broken.run(request, validate, () => assert.fail('must not send without persisted intent')));
});

test('request IDs cannot be reused for changed content; entries expire after 24 hours', async t => {
  const { guard, advance } = await fixture(t);
  let calls = 0;
  const send = async () => ({ key: { id: String(++calls) } });
  await guard.run(request, validate, send);
  await assert.rejects(guard.run({ ...request, to: '15557654321' }, validate, send), { code: 'REQUEST_ID_CONFLICT' });
  await assert.rejects(guard.run({ ...request, requestId: 'bad' }, validate, send), { code: 'INVALID_REQUEST_ID' });
  advance(24 * 60 * 60 * 1000);
  await guard.run(request, validate, send);
  assert.equal(calls, 2);
});
