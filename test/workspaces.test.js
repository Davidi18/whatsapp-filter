const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const { createWorkspace, environmentFor } = require('../services/workspace');
const routes = require('../handlers/workspaceRoutes');

function client(phone) {
  return {
    isEnabled: () => true,
    getStatus: () => ({ enabled: true, status: 'connected', phoneNumber: phone }),
    onMessage(callback) { this.message = callback; },
    onConnectionChange(callback) { this.connection = callback; },
    fetchGroups: async () => [{ id: '120363000000000000@g.us', subject: phone, participants: 3 }]
  };
}
const contact = { phone: '15551234567', name: 'Shared contact', type: 'PERSONAL' };
const payload = (id, body, fromMe = false, remoteJid = contact.phone + '@s.whatsapp.net') => ({
  event: fromMe ? 'SEND_MESSAGE' : 'MESSAGES_UPSERT', accountId: 'untrusted',
  data: { key: { id, remoteJid, fromMe }, message: { conversation: body }, messageTimestamp: Math.floor(Date.now() / 1000) }
});
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-workspaces-'));
  const workspaces = ['primary', 'secondary'].map((accountId, i) => createWorkspace({ accountId,
    directory: path.join(directory, accountId), useLegacyServices: false, env: {},
    baileysService: client('1555000000' + i) }));
  await Promise.all(workspaces.map(workspace => workspace.load()));
  workspaces.forEach(workspace => workspace.start());
  t.after(async () => { await Promise.all(workspaces.map(workspace => workspace.save())); await fs.rm(directory, { recursive: true, force: true }); });
  return { directory, workspaces, primary: workspaces[0], secondary: workspaces[1] };
}
async function listen(t, app) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('both number callbacks receive, filter and durably store their own conversations', async t => {
  const { primary, secondary, directory } = await fixture(t);
  primary.config.allowedNumbers.push(contact);
  await primary.baileysService.message(payload('same-id', 'Primary only'));
  await secondary.baileysService.message(payload('same-id', 'Not yet allowed'));
  assert.equal(primary.messageStore.getMessages(contact.phone).total, 1);
  assert.equal(secondary.messageStore.getMessages(contact.phone).total, 0);
  secondary.config.allowedNumbers.push(contact);
  await secondary.baileysService.message(payload('same-id', 'Secondary only'));
  await secondary.baileysService.message(payload('same-id', 'Duplicate delivery'));
  await secondary.baileysService.message(payload('outgoing-id', 'Reply from secondary', true));
  assert.equal(primary.messageStore.getMessages(contact.phone).messages[0].body, 'Primary only');
  assert.deepEqual(secondary.messageStore.getMessages(contact.phone).messages.map(message => message.body), ['Reply from secondary', 'Secondary only']);
  const saved = JSON.parse(await fs.readFile(path.join(directory, 'secondary', 'messages.json'), 'utf8'));
  assert.equal(saved[contact.phone].length, 2, 'Received messages reach disk before shutdown/autosave');
  assert.equal(secondary.statsService.getStats().events.MESSAGES_UPSERT.stored, 1);
  await Promise.all([primary.save(), secondary.save()]);
  const reloaded = createWorkspace({ accountId: 'secondary', directory: path.join(directory, 'secondary'), useLegacyServices: false, env: {}, baileysService: client('15550000001') });
  await reloaded.load();
  assert.equal(reloaded.messageStore.getMessages(contact.phone).messages[1].body, 'Secondary only');
  assert.equal(reloaded.config.allowedNumbers.length, 1);
  assert(reloaded.statsService.getRecentEvents().events.every(event => !event.messageBody?.includes('Primary')));
});

test('connection, groups, custom types and media are independent for each workspace', async t => {
  const { primary, secondary } = await fixture(t);
  await primary.baileysService.connection({ status: 'connected', phoneNumber: '15550000000' });
  await secondary.baileysService.connection({ status: 'connected', phoneNumber: '15550000001' });
  await secondary.baileysService.connection({ status: 'disconnected', willReconnect: true });
  assert.equal(primary.connectionService.getState().phoneNumber, '15550000000');
  assert.equal(primary.connectionService.getStatus(), 'connected');
  assert.equal(secondary.connectionService.getStatus(), 'disconnected');
  secondary.validators.setCustomTypes(['SECONDARY_ONLY'], []);
  assert(secondary.validators.isValidContactType('SECONDARY_ONLY'));
  assert(!primary.validators.isValidContactType('SECONDARY_ONLY'));
  secondary.config.allowedGroups.push({ groupId: '120363000000000000', name: 'Secondary group', type: 'GENERAL' });
  const groupMessage = payload('group-message', 'Secondary group history', false, '120363000000000000@g.us');
  await Promise.all([primary.baileysService.message(groupMessage), secondary.baileysService.message(groupMessage)]);
  assert.equal(primary.messageStore.getStats().totalMessages, 0);
  assert.equal(secondary.messageStore.getStats().totalMessages, 1);
  const mediaId = await secondary.mediaStore.saveMedia('same-message-id', Buffer.from('secondary media'), 'image/png');
  assert.equal(primary.mediaStore.getMedia(mediaId), null);
  assert.equal(await fs.readFile(secondary.mediaStore.getMedia(mediaId).filePath, 'utf8'), 'secondary media');
});

test('scoped APIs isolate config, history, routing, backup, deletion and media; legacy remains primary', async t => {
  const { primary, secondary } = await fixture(t);
  const app = express(); app.use(express.json());
  app.use('/api', (req, res, next) => req.headers.authorization === 'Bearer test' ? next() : res.sendStatus(401));
  app.use('/api/accounts/primary', routes(primary, {})); app.use('/api/accounts/secondary', routes(secondary, {}));
  app.use('/api/accounts', (req, res) => res.sendStatus(404)); app.use('/api', routes(primary, {}));
  const base = await listen(t, app);
  async function api(url, method = 'GET', data) {
    const response = await fetch(base + '/api' + url, { method, headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, ...(data ? { body: JSON.stringify(data) } : {}) });
    assert(response.ok, `${method} ${url}: ${response.status} ${response.ok ? '' : await response.text()}`);
    return response.json();
  }
  assert.equal((await fetch(base + '/api/accounts/secondary/messages?phone=15551234567')).status, 401);
  assert.equal((await fetch(base + '/api/accounts/unknown/config', { headers: { Authorization: 'Bearer test' } })).status, 404);
  await api('/accounts/secondary/contacts/add', 'POST', contact);
  assert.equal((await api('/accounts/secondary/config')).contacts.length, 1);
  assert.equal((await api('/config')).contacts.length, 0);
  await api('/contacts/add', 'POST', contact);
  await primary.baileysService.message(payload('shared', 'Primary archive'));
  await secondary.baileysService.message(payload('shared', 'Secondary archive'));
  assert.equal((await api('/messages?phone=' + contact.phone)).messages[0].body, 'Primary archive');
  assert.equal((await api('/accounts/secondary/messages?phone=' + contact.phone)).messages[0].body, 'Secondary archive');
  assert.equal((await api('/accounts/secondary/config/export')).accountId, 'secondary');
  await api('/accounts/secondary/messages/' + contact.phone, 'DELETE');
  assert.equal((await api('/messages?phone=' + contact.phone)).total, 1);
  assert.equal((await api('/accounts/secondary/messages/stats')).totalMessages, 0);
  await api('/accounts/secondary/webhook', 'POST', { url: 'http://127.0.0.1:9/secondary-only' });
  assert.equal((await api('/config')).webhookUrl, '');
  assert.equal((await api('/accounts/secondary/config')).webhookUrl, 'http://127.0.0.1:9/secondary-only');
  assert.equal((await api('/accounts/secondary/baileys/groups')).groups[0].subject, '15550000001');
  const mediaId = await secondary.mediaStore.saveMedia('media', Buffer.from('scoped'), 'image/png');
  const headers = { Authorization: 'Bearer test' };
  assert.equal((await fetch(base + '/api/media/' + mediaId, { headers })).status, 404);
  const media = await fetch(base + '/api/accounts/secondary/media/' + mediaId, { headers });
  assert.equal(await media.text(), 'scoped'); assert.equal(media.headers.get('cache-control'), 'private, no-store');
});

test('a mismatched dashboard account cannot read or overwrite another account via scoped or legacy URLs', async t => {
  const { primary, secondary } = await fixture(t);
  const app = express();
  app.use(express.json());
  app.use('/api/accounts/primary', routes(primary, {}));
  app.use('/api/accounts/secondary', routes(secondary, {}));
  app.use('/api', routes(primary, {}));
  const base = await listen(t, app);
  for (const [path, workspace] of [['/api', primary], ['/api/accounts/primary', primary], ['/api/accounts/secondary', secondary]]) {
    const { accountId } = workspace;
    const otherId = accountId === 'primary' ? 'secondary' : 'primary';
    const correct = await fetch(base + path + '/config', { headers: { 'X-WhatsApp-Account': accountId } });
    assert.equal(correct.headers.get('X-WhatsApp-Account'), accountId);
    assert.equal((await correct.json()).accountId, accountId);
    for (const [endpoint, body] of [
      ['/config'], ['/baileys/groups'], ['/contacts', { contacts: [contact] }],
      ['/groups/add', { groupId: '120363000000000000', type: 'GENERAL', name: 'Group' }],
      ['/webhook', { url: 'https://example.invalid/wrong' }],
      ['/webhooks/types', { typeWebhooks: { GENERAL: 'https://example.invalid/wrong' } }]
    ]) {
      const response = await fetch(base + path + endpoint, { method: body ? 'POST' : 'GET',
        headers: { 'X-WhatsApp-Account': otherId, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 409, path + endpoint);
      assert.equal(response.headers.get('X-WhatsApp-Account'), accountId);
    }
    assert.deepEqual(workspace.config.allowedNumbers, []);
    assert.deepEqual(workspace.config.allowedGroups, []);
    assert.equal(workspace.webhookService.getUrl(), '');
    assert.deepEqual(workspace.webhookService.getTypeWebhooks(), {});
  }
});

test('each number forwards only to its own webhook with an explicit account identity', async t => {
  const { primary, secondary } = await fixture(t);
  const received = [];
  const receiver = express(); receiver.use(express.json());
  receiver.post('/:account', (req, res) => { received.push({ destination: req.params.account, payload: req.body }); res.sendStatus(200); });
  const url = await listen(t, receiver);
  for (const workspace of [primary, secondary]) { workspace.config.allowedNumbers.push(contact); workspace.webhookService.init(url + '/' + workspace.accountId); }
  await Promise.all([primary.baileysService.message(payload('p', 'Primary')), secondary.baileysService.message(payload('s', 'Secondary'))]);
  assert.deepEqual(received.map(item => [item.destination, item.payload.accountId]).sort(), [['primary', 'primary'], ['secondary', 'secondary']]);
});

test('secondary defaults never inherit primary destinations, including the old mirror webhook', () => {
  const keys = ['WEBHOOK_URL', 'SECONDARY_WEBHOOK_URL', 'SLACK_WEBHOOK_URL', 'SECONDARY_ACCOUNT_WEBHOOK_URL'];
  const previous = keys.map(key => process.env[key]);
  try {
    process.env.WEBHOOK_URL = 'https://primary.invalid'; process.env.SECONDARY_WEBHOOK_URL = 'https://primary-mirror.invalid'; process.env.SLACK_WEBHOOK_URL = 'https://primary-alerts.invalid';
    delete process.env.SECONDARY_ACCOUNT_WEBHOOK_URL;
    assert.equal(environmentFor('secondary').WEBHOOK_URL, undefined);
    assert.equal(environmentFor('secondary').SECONDARY_WEBHOOK_URL, undefined);
    assert.equal(environmentFor('secondary').SLACK_WEBHOOK_URL, undefined);
    process.env.SECONDARY_ACCOUNT_WEBHOOK_URL = 'https://secondary.invalid';
    assert.equal(environmentFor('secondary').WEBHOOK_URL, 'https://secondary.invalid');
  } finally { keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]); }
});
