const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const mcpRoutes = require('../handlers/mcpRoutes');
const { parseClients, authenticate, hashToken } = require('../services/mcpAuth');
const { generateKey } = require('../scripts/mcp-key');
const { createAccounts } = require('../services/baileysAccounts');
const { createMessageStore } = require('../services/messageStore');

const credentials = (id, args) => JSON.parse(generateKey(['--name', id, ...args]));
const reader = credentials('reader', ['--read', 'secondary']);
const writer = credentials('writer', ['--read', 'secondary', '--send', 'secondary']);
const sendOnly = credentials('sender', ['--send', 'secondary']);
const primary = credentials('primary-reader', ['--read', 'primary']);
const logs = [];
const logger = { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) };

async function fixture(t, { clients = [reader.client, writer.client, sendOnly.client, primary.client], minIntervalMs = 10000 } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-mcp-'));
  const services = Object.fromEntries(['primary', 'secondary'].map(id => [id, {
    sent: [], fail: false, connected: true,
    isEnabled: () => true,
    isConnected() { return this.connected; },
    getStatus() { return { enabled: true, status: this.connected ? 'connected' : 'disconnected', phoneNumber: id + '-private-phone', qrCode: 'never-expose' }; },
    async sendMessage(to, message) {
      this.sent.push({ to, message });
      if (this.fail) throw new Error('private socket failure');
      return { key: { id: id + '-sent-' + this.sent.length } };
    },
    async disconnect() { this.connected = false; }
  }]));
  const settingsPath = path.join(directory, 'accounts.json');
  const accounts = createAccounts({ services, settingsPath, minIntervalMs });
  await accounts.load();
  const workspaces = ['primary', 'secondary'].map(accountId => {
    const messageStore = createMessageStore({ filePath: path.join(directory, accountId + '.json') });
    messageStore.storeMessage('972501234567', { id: accountId + '-message', body: accountId + ' private text', thumbBase64: 'omit-thumbnail' });
    messageStore.storeMessage('120363123456789@g.us', { id: accountId + '-group', body: accountId + ' group text' });
    return { accountId, messageStore, config: {
      allowedNumbers: [{ phone: '972501234567', name: accountId + ' contact', type: 'client', webhook: 'private-config' }],
      allowedGroups: [{ groupId: '120363123456789@g.us', name: accountId + ' group', type: 'group' }]
    } };
  });
  const app = express();
  app.use('/mcp', mcpRoutes({ accounts, workspaces, env: { MCP_CLIENTS_JSON: JSON.stringify(clients), BASE_URL: 'https://whatsapp-filter.example' }, logger }));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(async () => {
    await new Promise(resolve => { http.closeAllConnections(); http.close(resolve); });
    await accounts.stop();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  async function connect(credential) {
    const client = new Client({ name: 'mcp-integration-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: 'Bearer ' + credential.token } } });
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }
  async function raw({ authorization = 'Bearer ' + reader.token, method = 'POST', body, headers = {} } = {}) {
    return fetch(url, { method, headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      ...(authorization ? { Authorization: authorization } : {}), ...headers },
    ...(method === 'POST' ? { body: body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}) });
  }
  return { accounts, services, settingsPath, workspaces, connect, raw };
}
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const data = response => response.structuredContent;
const message = { accountId: 'secondary', to: '+972501234567', message: 'One authorized message', requestId: 'intent-00000001' };

test('MCP credentials require explicit permissions, unique identities, hashes, and valid expiry', () => {
  assert.deepEqual(parseClients(undefined), []);
  assert.deepEqual(parseClients('[]'), []);
  assert.equal(hashToken(reader.token), reader.client.tokenHash);
  assert.equal(authenticate([reader.client], 'Bearer ' + reader.token).id, 'reader');
  assert.equal(authenticate([reader.client], 'Bearer waf_mcp_' + 'x'.repeat(43)), null);
  assert.equal(authenticate([reader.client], 'Basic admin:secret'), null);
  const expired = { ...reader.client, expiresAt: '2000-01-01T00:00:00Z' };
  assert.equal(authenticate([expired], 'Bearer ' + reader.token), null);
  for (const value of ['{secret', '{}', JSON.stringify([{ ...reader.client, token: 'plaintext-secret' }]),
    JSON.stringify([{ ...reader.client, accounts: {} }]), JSON.stringify([{ ...reader.client, accounts: { other: ['read'] } }]),
    JSON.stringify([{ ...reader.client, accounts: { secondary: ['admin'] } }]),
    JSON.stringify([reader.client, reader.client]), JSON.stringify([reader.client, { ...reader.client, id: 'duplicate-hash' }])]) {
    assert.throws(() => parseClients(value), error => !error.message.includes('plaintext-secret') && error.message.includes('MCP_CLIENTS_JSON'));
  }
  assert.throws(() => generateKey(['--name', 'no-scopes']), /Invalid MCP_CLIENTS_JSON/);
  assert.throws(() => generateKey(['--name', 'test', '--read', 'unknown']), /Account must/);
  assert.throws(() => generateKey(['--name', 'test', '--read', 'primary', '--expires', '2000-01-01T00:00:00Z']), /future/);
});

test('HTTP authentication, origins, methods, size limits and malformed bodies fail closed', async t => {
  const { raw } = await fixture(t);
  for (const authorization of [null, 'Basic YWRtaW46cGFzcw==', 'Bearer admin-session', 'Bearer waf_mcp_' + 'x'.repeat(43)]) {
    const response = await raw({ authorization });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('www-authenticate'), /Bearer/);
  }
  assert.equal((await raw({ headers: { Origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await raw({ headers: { Origin: 'null' } })).status, 403);
  assert.equal((await raw({ headers: { Origin: 'https://whatsapp-filter.example' } })).status, 200);
  for (const method of ['GET', 'DELETE', 'HEAD']) {
    const response = await raw({ method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
    assert.match(response.headers.get('content-type'), /application\/json/);
  }
  assert.equal((await raw({ body: '{malformed' })).status, 400);
  assert.equal((await raw({ body: JSON.stringify({ text: 'x'.repeat(66000) }) })).status, 413);
  const expired = await fixture(t, { clients: [{ ...reader.client, expiresAt: '2000-01-01T00:00:00Z' }] });
  assert.equal((await expired.raw()).status, 401);
  const disabled = await fixture(t, { clients: [] });
  assert.equal((await disabled.raw()).status, 503);
});

test('real SDK initialization and read tools preserve account isolation and omit private settings', async t => {
  const { connect, services } = await fixture(t);
  const secondaryClient = await connect(reader);
  const primaryClient = await connect(primary);
  const tools = (await secondaryClient.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['whatsapp_accounts', 'whatsapp_contacts', 'whatsapp_conversations', 'whatsapp_messages']);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  assert.deepEqual(tools.find(tool => tool.name === 'whatsapp_messages').inputSchema.properties.accountId.enum, ['secondary']);
  const status = data(await call(secondaryClient, 'whatsapp_accounts'));
  assert.equal(status.accounts.length, 1);
  assert.equal(status.accounts[0].accountId, 'secondary');
  assert.equal(status.accounts[0].sendingEnabled, false);
  assert.ok(!JSON.stringify(status).includes('qrCode'));
  const contacts = data(await call(secondaryClient, 'whatsapp_contacts', { accountId: 'secondary', kind: 'group' }));
  assert.equal(contacts.total, 1);
  assert.equal(contacts.items[0].name, 'secondary group');
  assert.ok(!JSON.stringify(contacts).includes('private-config'));
  const conversations = data(await call(secondaryClient, 'whatsapp_conversations', { accountId: 'secondary', limit: 1 }));
  assert.equal(conversations.items.length, 1);
  assert.equal(conversations.total, 2);
  assert.equal(conversations.hasMore, true);
  const saved = data(await call(secondaryClient, 'whatsapp_messages', { accountId: 'secondary', chatId: '972501234567' }));
  assert.equal(saved.messages[0].body, 'secondary private text');
  assert.equal(saved.messages[0].thumbBase64, undefined);
  const first = data(await call(primaryClient, 'whatsapp_messages', { accountId: 'primary', chatId: '972501234567' }));
  assert.equal(first.messages[0].body, 'primary private text');
  assert.equal((await call(secondaryClient, 'whatsapp_messages', { accountId: 'primary', chatId: '972501234567' })).isError, true);
  assert.equal((await call(secondaryClient, 'whatsapp_send', message)).isError, true);
  assert.equal(services.primary.sent.length + services.secondary.sent.length, 0);
});

test('MCP sending honors account switches, idempotency, cooldown, and input validation', async t => {
  const { connect, accounts, services, settingsPath } = await fixture(t);
  const client = await connect(writer);
  assert.equal(data(await call(client, 'whatsapp_send', message)).error.code, 'SENDING_DISABLED');
  await accounts.setSending('secondary', true);
  for (const invalid of [{ ...message, accountId: 'primary' }, { ...message, requestId: undefined },
    { ...message, to: 'not-a-group@g.us' }, { ...message, to: ['972501234567'] },
    { ...message, message: ' ' }, { ...message, message: 'x'.repeat(10001) }]) {
    assert.equal((await call(client, 'whatsapp_send', invalid)).isError, true);
  }
  assert.equal(services.secondary.sent.length, 0);
  const sent = data(await call(client, 'whatsapp_send', message));
  assert.equal(sent.messageId, 'secondary-sent-1');
  assert.equal(sent.replayed, false);
  assert.equal(data(await call(client, 'whatsapp_send', message)).replayed, true);
  assert.equal(data(await call(client, 'whatsapp_send', { ...message, message: 'changed' })).error.code, 'REQUEST_ID_CONFLICT');
  const cooldown = data(await call(client, 'whatsapp_send', { ...message, requestId: 'another-intent' }));
  assert.equal(cooldown.error.code, 'SEND_COOLDOWN');
  assert.ok(cooldown.error.retryAfterSeconds > 0);
  assert.equal(services.secondary.sent.length, 1);
  assert.equal(services.primary.sent.length, 0);
  const journal = JSON.parse(await fs.readFile(path.join(path.dirname(settingsPath), 'outbound-attempts.json'), 'utf8'));
  assert.match(Object.keys(journal)[0], /^secondary:mcp-/);
  assert.ok(!JSON.stringify(journal).includes(message.message));
  await accounts.setSending('secondary', false);
  assert.equal(data(await call(client, 'whatsapp_send', { ...message, requestId: 'switch-off-id' })).error.code, 'SENDING_DISABLED');
  assert.ok(!JSON.stringify(logs).includes(message.message));
  assert.ok(!JSON.stringify(logs).includes(writer.token));
});

test('send-only agents cannot read archives; request IDs are isolated between agents', async t => {
  const { connect, accounts, services } = await fixture(t, { minIntervalMs: 0 });
  await accounts.setSending('secondary', true);
  const sender = await connect(sendOnly);
  const other = await connect(writer);
  assert.deepEqual((await sender.listTools()).tools.map(tool => tool.name), ['whatsapp_accounts', 'whatsapp_send']);
  assert.equal((await call(sender, 'whatsapp_messages', { accountId: 'secondary', chatId: '972501234567' })).isError, true);
  assert.equal(data(await call(sender, 'whatsapp_send', message)).replayed, false);
  assert.equal(data(await call(other, 'whatsapp_send', message)).replayed, false);
  assert.equal(data(await call(sender, 'whatsapp_send', message)).replayed, true);
  assert.equal(services.secondary.sent.length, 2);
});

test('uncertain WhatsApp outcomes never replay a send and internal errors stay private', async t => {
  const { connect, accounts, services, workspaces } = await fixture(t, { minIntervalMs: 0 });
  await accounts.setSending('secondary', true);
  const client = await connect(writer);
  services.secondary.fail = true;
  assert.equal(data(await call(client, 'whatsapp_send', message)).error.code, 'SEND_UNCERTAIN');
  assert.equal(data(await call(client, 'whatsapp_send', message)).error.code, 'SEND_UNCERTAIN');
  assert.equal(services.secondary.sent.length, 1);
  workspaces[1].messageStore.getPhones = () => { throw new Error('/private/path/secret'); };
  const failed = await call(client, 'whatsapp_conversations', { accountId: 'secondary' });
  assert.equal(failed.isError, true);
  assert.equal(data(failed).error.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(failed).includes('/private/path/secret'));
});

test('MCP endpoint applies its own request limit', async t => {
  const { raw } = await fixture(t);
  for (let i = 0; i < 120; i++) assert.equal((await raw({ method: 'GET' })).status, 405);
  const limited = await raw();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('MCP sending accepts one WhatsApp group ID as the recipient', async t => {
  const { connect, accounts, services } = await fixture(t);
  const client = await connect(writer);
  await accounts.setSending('secondary', true);
  const sent = data(await call(client, 'whatsapp_send', { ...message, to: '120363123456789@g.us', requestId: 'group-intent-1' }));
  assert.equal(sent.messageId, 'secondary-sent-1');
  assert.equal(services.secondary.sent.length, 1);
  assert.equal(JSON.stringify(services.secondary.sent[0]).includes('120363123456789@g.us'), true);
});
