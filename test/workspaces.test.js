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
  for (const workspace of workspaces) await workspace.baileysService.connection(workspace.baileysService.getStatus());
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

test('pairing another phone in the same tab separates its allowlist and forwarding, including after restart', async t => {
  const { primary, secondary, directory } = await fixture(t);
  const connect = (workspace, phoneNumber) => workspace.baileysService.connection({ status: 'connected', phoneNumber });
  await connect(primary, '15550000000');
  primary.config.allowedNumbers.push(contact);
  primary.config.allowedGroups.push({ groupId: '120363000000000000', name: 'Work group', type: 'GENERAL' });
  primary.config.customContactTypes = ['CLIENTS'];
  primary.config.webhookUrl = 'https://example.invalid/business';
  primary.config.typeWebhooks = { GENERAL: 'https://example.invalid/groups' };
  await primary.saveConfig();
  await connect(primary, '15550000002');
  assert.deepEqual(primary.config.allowedNumbers, []);
  assert.deepEqual(primary.config.allowedGroups, []);
  assert.deepEqual(primary.config.customContactTypes, []);
  assert.equal(primary.webhookService.getWebhookForType('GENERAL'), '');
  await primary.baileysService.message(payload('work', 'Not on personal list'));
  assert.equal(primary.messageStore.getStats().totalMessages, 0);
  primary.config.allowedNumbers.push({ ...contact, name: 'Personal' });
  await primary.saveConfig();
  const restoredPath = path.join(directory, 'restarted');
  await fs.mkdir(restoredPath);
  await fs.copyFile(path.join(directory, 'primary', 'contacts.json'), path.join(restoredPath, 'contacts.json'));
  const reloaded = createWorkspace({ accountId: 'primary', directory: restoredPath,
    useLegacyServices: false, env: {}, baileysService: client('15550000002') });
  await reloaded.load(); reloaded.start();
  t.after(() => { reloaded.statsService.stopAutoSave(); reloaded.messageStore.stopAutoSave(); });
  await connect(reloaded, '15550000002');
  assert.equal(reloaded.config.allowedNumbers[0].name, 'Personal');
  await connect(reloaded, '15550000000');
  assert.deepEqual(reloaded.config.allowedNumbers, [contact]);
  assert.equal(reloaded.config.allowedGroups[0].name, 'Work group');
  assert(reloaded.validators.isValidContactType('CLIENTS'));
  assert.equal(reloaded.webhookService.getUrl(), 'https://example.invalid/business');
  assert.equal(reloaded.webhookService.getWebhookForType('GENERAL'), 'https://example.invalid/groups');
  assert.deepEqual(secondary.config.allowedNumbers, []);
});

test('the live WhatsApp group picker discards results from a phone that was just replaced', async t => {
  const { primary } = await fixture(t);
  const app = express();
  app.use(routes(primary, {}));
  const base = await listen(t, app);
  const revision = primary.routing.describe().revision;
  primary.baileysService.fetchGroups = async () => {
    await primary.baileysService.connection({ status: 'connected', phoneNumber: '15550000009' });
    return [{ id: '120363000000000000@g.us', subject: 'Old work group' }];
  };
  const response = await fetch(base + '/baileys/groups', { headers: { 'X-Routing-Revision': revision } });
  assert.equal(response.status, 409);
  assert.equal(response.headers.get('X-Routing-Revision'), primary.routing.describe().revision);
  assert.equal((await response.json()).groups, undefined);
});

test('relinking while an allowed message is being saved cannot send it to the next phone’s webhook', async t => {
  const { primary } = await fixture(t);
  primary.config.allowedNumbers.push(contact);
  const save = primary.messageStore.save;
  let release;
  primary.messageStore.save = () => new Promise(resolve => { release = resolve; });
  const pending = primary.baileysService.message(payload('in-flight', 'Business only'));
  primary.messageStore.save = save;
  assert.equal(typeof release, 'function');
  await primary.baileysService.connection({ status: 'connected', phoneNumber: '15550000009' });
  primary.webhookService.init('https://example.invalid/personal');
  const deliveries = [];
  primary.webhookService.forward = async message => deliveries.push(message);
  release();
  await pending;
  assert.deepEqual(deliveries, []);
});

test('a legacy list can be separated and recovered after restart without exposing the backup or accepting stale edits', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-legacy-'));
  const file = path.join(directory, 'contacts.json');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const url = 'https://example.invalid/work';
  const legacy = { allowedNumbers: [contact], allowedGroups: [{ groupId: '120363000000000000', name: 'Work group', type: 'GENERAL' }],
    webhookUrl: url, typeWebhooks: { GENERAL: url + '/groups' }, customContactTypes: ['CLIENT'] };
  await fs.writeFile(file, JSON.stringify(legacy));
  const load = async () => {
    const workspace = createWorkspace({ directory, accountId: 'primary', env: {}, useLegacyServices: false, baileysService: client('15550000000') });
    await workspace.load();
    await workspace.routing.bind('15550000000');
    const app = express(); app.use(express.json()); app.use(routes(workspace, {}));
    const base = await listen(t, app);
    const read = async path => (await fetch(base + path)).json();
    const post = (path, body, revision) => fetch(base + path, { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-WhatsApp-Account': 'primary', 'X-Routing-Revision': revision
    }, body: JSON.stringify(body) });
    return { workspace, read, post };
  };
  const first = await load();
  const original = await first.read('/config');
  const revision = original.routing.revision;
  assert.deepEqual(original.contacts, legacy.allowedNumbers);
  assert.equal(original.routing.phone, '15550000000');
  assert.equal((await first.post('/config/list', { action: 'separate', revision }, revision)).status, 200);
  assert.equal((await first.post('/contacts', { contacts: [contact] }, revision)).status, 409);
  assert.equal((await first.post('/webhook', { url }, revision)).status, 409);
  assert.equal((await first.post('/config/list', { action: 'restore', revision }, revision)).status, 409);
  assert.equal(first.workspace.webhookService.getWebhookForType('GENERAL'), '');
  const restarted = await load();
  const clean = await restarted.read('/config');
  assert.deepEqual(clean.contacts, []);
  assert.deepEqual(clean.groups, []);
  assert.equal(clean.routing.hasPrevious, true);
  assert(!JSON.stringify(clean).includes('Work group'));
  assert(!JSON.stringify(await restarted.read('/config/export')).includes(url));
  const current = clean.routing.revision;
  assert.equal((await restarted.post('/config/list', { action: 'restore', revision: current }, current)).status, 200);
  const restored = await restarted.read('/config');
  assert.deepEqual(restored.contacts, original.contacts);
  assert.deepEqual(restored.groups, original.groups);
  assert.equal(restored.webhookUrl, url);
  assert.equal(restarted.workspace.webhookService.getWebhookForType('GENERAL'), url + '/groups');
  assert(restarted.workspace.validators.isValidContactType('CLIENT'));
});

test('a failed list switch keeps the current filter, destinations and revision', async t => {
  const { primary, directory } = await fixture(t);
  primary.config.allowedNumbers.push(contact);
  primary.config.webhookUrl = 'https://example.invalid/current';
  primary.webhookService.init(primary.config.webhookUrl);
  await primary.saveConfig();
  const before = primary.routing.describe();
  // Prevent the atomic writer from creating its temporary file.
  const obstruction = path.join(directory, 'primary', 'contacts.json.tmp');
  await fs.mkdir(obstruction);
  try {
    const pending = primary.routing.change('separate', before.revision);
    assert.deepEqual(primary.config.allowedNumbers, [contact]);
    assert.equal(primary.webhookService.getUrl(), 'https://example.invalid/current');
    await assert.rejects(pending, { code: 'EISDIR' });
    assert.deepEqual(primary.routing.describe(), before);
    assert(!primary.routing.isChanging());
    assert.deepEqual(primary.config.allowedNumbers, [contact]);
    assert.equal(primary.webhookService.getUrl(), 'https://example.invalid/current');
  } finally {
    await fs.rmdir(obstruction);
  }
});

test('connection, groups, custom types and media are independent for each workspace', async t => {
  const { primary, secondary } = await fixture(t);
  await primary.baileysService.connection({ status: 'connected', phoneNumber: '15550000000' });
  await secondary.baileysService.connection({ status: 'connected', phoneNumber: '15550000001' });
  await secondary.baileysService.connection({ status: 'disconnected', willReconnect: true });
  assert.equal(primary.connectionService.getState().phoneNumber, '15550000000');
  assert.equal(primary.connectionService.getStatus(), 'connected');
  assert.equal(secondary.connectionService.getStatus(), 'disconnected');
  await secondary.baileysService.connection(secondary.baileysService.getStatus());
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
