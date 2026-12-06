const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createAccounts } = require('../services/baileysAccounts');
const accountRoutes = require('../handlers/accountRoutes');

function fakeService(id) {
  let connected = true;
  const calls = [];
  return {
    calls, isEnabled: () => true, isConnected: () => connected,
    getStatus: () => ({ enabled: true, status: connected ? 'connected' : 'disconnected', phoneNumber: id }),
    getQRCode: () => ({ available: true, base64: `qr-${id}` }),
    requestPairingCode: async phone => `${id}:${phone}`,
    sendMessage: async (to, message) => { calls.push(['send', to, message]); return { key: { id } }; },
    connect: async () => { connected = true; calls.push(['connect']); return true; },
    disconnect: async () => { connected = false; calls.push(['disconnect']); },
    logout: async () => { connected = false; calls.push(['logout']); },
    clearAuthState: async () => { calls.push(['clear']); }
  };
}
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-accounts-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const settingsPath = path.join(directory, 'settings.json');
  const services = { primary: fakeService('primary'), secondary: fakeService('secondary') };
  const accounts = createAccounts({ services, settingsPath });
  await accounts.load();
  return { accounts, services, settingsPath };
}

test('secondary sending defaults off; explicit account selection never falls back', async t => {
  const { accounts, services } = await fixture(t);
  await assert.rejects(accounts.send('secondary', '15551234567', 'Hello'), { status: 403 });
  await assert.rejects(accounts.send('other', '15551234567', 'Hello'), { status: 404 });
  await accounts.setSending('secondary', true);
  await accounts.send('secondary', '+15551234567', 'Hello');
  assert.deepEqual(services.secondary.calls, [['send', '15551234567', 'Hello']]);
  assert.deepEqual(services.primary.calls, []);
  await accounts.setSending('secondary', false);
  await assert.rejects(accounts.send('secondary', '15551234567', 'No'), { status: 403 });
  await accounts.setSending('primary', false);
  await assert.rejects(accounts.send('primary', '15551234567', 'No'), { status: 403 });
});

test('independent switches persist with concurrent writes and across restart', async t => {
  const { accounts, services, settingsPath } = await fixture(t);
  await Promise.all([accounts.setSending('primary', false), accounts.setSending('secondary', true)]);
  const restored = createAccounts({ services, settingsPath });
  await restored.load();
  assert.equal(restored.status('primary').sendingEnabled, false);
  assert.equal(restored.status('secondary').sendingEnabled, true);
  await assert.rejects(restored.setSending('secondary', 'false'), { status: 400 });
  await fs.writeFile(settingsPath, '{}');
  await assert.rejects(restored.load(), /Invalid WhatsApp sending settings/);
});

test('failed settings writes do not change sending permissions', async t => {
  const { services } = await fixture(t);
  const accounts = createAccounts({ services, settingsPath: '/dev/null/not-a-directory/settings.json' });
  await assert.rejects(accounts.setSending('secondary', true));
  assert.equal(accounts.status('secondary').sendingEnabled, false);
});

test('secondary connect, restart, disconnect and unlink affect only that account', async t => {
  const { accounts, services, settingsPath } = await fixture(t);
  await accounts.disconnect('secondary');
  await accounts.connect('secondary');
  await services.secondary.disconnect();
  const restored = createAccounts({ services, settingsPath });
  await restored.load();
  await restored.start();
  assert.equal(services.secondary.isConnected(), true);
  await restored.disconnect('secondary', true);
  assert.deepEqual(services.secondary.calls.slice(-2), [['logout'], ['clear']]);
  assert.deepEqual(services.primary.calls, []);
  const stopped = createAccounts({ services, settingsPath });
  await stopped.load();
  await stopped.start();
  assert.equal(services.secondary.isConnected(), false);
});

test('invalid messages and disconnected accounts cannot send', async t => {
  const { accounts, services } = await fixture(t);
  for (const [to, message] of [[{}, 'x'], ['123', 'x'], ['15551234567', {}], ['15551234567', '  '], ['15551234567', 'a'.repeat(10001)]]) {
    await assert.rejects(accounts.send('primary', to, message), { status: 400 });
  }
  await accounts.disconnect('primary');
  await assert.rejects(accounts.send('primary', '15551234567', 'Hello'), { status: 409 });
  assert.equal(services.primary.calls.filter(call => call[0] === 'send').length, 0);
});

test('account HTTP API enforces auth, strict booleans and send permissions', async t => {
  const { accounts, services } = await fixture(t);
  const app = express();
  app.use(express.json());
  app.use('/api', (req, res, next) => req.headers.authorization === 'Bearer test-session' ? next() : res.sendStatus(401));
  app.use('/api/baileys/accounts', accountRoutes(accounts));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}/api/baileys/accounts`;
  async function request(route, method = 'GET', body, authenticated = true, headers = {}) {
    return fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: 'Bearer test-session' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  assert.equal((await request('', 'GET', undefined, false)).status, 401);
  assert.equal((await (await request('')).json()).accounts.length, 2);
  assert.equal((await request('/other/status')).status, 404);
  assert.equal((await request('/secondary/settings', 'PATCH', { sendingEnabled: 'true' })).status, 400);
  assert.equal((await request('/secondary/settings', 'PATCH', { sendingEnabled: true }, false)).status, 401);
  const message = { to: '15551234567', message: 'A single message' };
  assert.equal((await request('/secondary/send', 'POST', message)).status, 403);
  assert.equal((await request('/secondary/settings', 'PATCH', { sendingEnabled: true })).status, 200);
  const headers = { 'Idempotency-Key': 'http-send-0001' };
  assert.equal((await (await request('/secondary/send', 'POST', message, true, headers)).json()).accountId, 'secondary');
  assert.equal((await (await request('/secondary/send', 'POST', message, true, headers)).json()).replayed, true);
  assert.equal(services.secondary.calls.filter(call => call[0] === 'send').length, 1);
  const tooSoon = await request('/secondary/send', 'POST', message, true, { 'Idempotency-Key': 'http-send-0002' });
  assert.equal(tooSoon.status, 429);
  assert.ok(Number(tooSoon.headers.get('Retry-After')) > 0);
  assert.equal((await (await request('/secondary/qrcode')).json()).base64, 'qr-secondary');
  assert.equal((await request('/secondary/pairing-code', 'POST', { phone: {} })).status, 400);
  await request('/secondary/disconnect', 'POST', {});
  assert.equal((await request('/secondary/send', 'POST', message)).status, 409);
  assert.deepEqual(services.primary.calls, []);
});
