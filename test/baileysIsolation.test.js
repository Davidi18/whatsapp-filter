const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

async function mockedClient(t, versionGate) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-isolation-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sockets = [];
  const authPaths = [];
  const filename = require.resolve('../services/baileys');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = name => {
    if (name === '@whiskeysockets/baileys') return {
      default: () => {
        const number = String(sockets.length + 1);
        const socket = { ev: new EventEmitter(), user: { id: `1555123456${number}:1@s.whatsapp.net` },
          sent: [], end() { this.ended = true; }, logout: async () => {},
          async sendMessage(to, message) { this.sent.push({ to, message }); return { key: { id: number } }; } };
        sockets.push(socket); return socket;
      },
      useMultiFileAuthState: async authPath => { authPaths.push(authPath); return { state: { creds: {}, keys: {} }, saveCreds: async () => {} }; },
      fetchLatestWaWebVersion: async () => { if (versionGate) await versionGate; return { isLatest: true, version: [2, 3000, 1] }; },
      makeCacheableSignalKeyStore: keys => keys,
      DisconnectReason: {}, isJidBroadcast: () => false
    };
    return originalRequire(name);
  };
  loaded._compile(await fs.readFile(filename, 'utf8'), filename);
  const create = id => loaded.exports.createBaileysService({ enabled: () => true,
    authDir: path.join(directory, id), lidStore: { load: async () => {} } });
  return { create, sockets, authPaths, directory };
}
async function emit(socket, name, data) {
  await Promise.all(socket.ev.listeners(name).map(callback => callback(data)));
}

test('LID mappings for the same identifier remain account-specific', async t => {
  const { createLidStore } = require('../services/lidStore');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-lids-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const firstPath = path.join(directory, 'primary.json');
  const secondPath = path.join(directory, 'secondary.json');
  await fs.writeFile(firstPath, JSON.stringify({ '12345': { phone: '15551234567' } }));
  await fs.writeFile(secondPath, JSON.stringify({ '12345': { phone: '15557654321' } }));
  const first = createLidStore(firstPath);
  const second = createLidStore(secondPath);
  await Promise.all([first.load(), second.load()]);
  assert.equal(first.resolve('12345@lid').phone, '15551234567');
  assert.equal(second.resolve('12345@lid').phone, '15557654321');
});

test('two clients isolate sockets, auth directories, QR codes, callbacks and logout', async t => {
  const { create, sockets, authPaths, directory } = await mockedClient(t);
  const primary = create('primary');
  const secondary = create('secondary');
  t.after(async () => { await primary.disconnect(); await secondary.disconnect(); });
  const primaryEvents = [];
  primary.onConnectionChange(update => primaryEvents.push(update.status));
  const first = primary.connect();
  assert.equal(first, primary.connect(), 'Concurrent connect must reuse the attempt');
  await first;
  await secondary.connect();
  assert.deepEqual(authPaths, [path.join(directory, 'primary'), path.join(directory, 'secondary')]);
  await emit(sockets[0], 'connection.update', { connection: 'open' });
  await emit(sockets[1], 'connection.update', { qr: 'secondary-only-qr' });
  assert.equal(primary.getStatus().status, 'connected');
  assert.equal(primary.getQRCode().available, false);
  assert.equal(secondary.getQRCode().raw, 'secondary-only-qr');
  assert.deepEqual(primaryEvents, ['connected']);
  await emit(sockets[1], 'connection.update', { connection: 'open' });
  await secondary.sendMessage('15559876543', 'Secondary message');
  assert.equal(sockets[0].sent.length, 0);
  assert.equal(sockets[1].sent.length, 1);
  await fs.writeFile(path.join(directory, 'primary', 'keep.txt'), 'primary auth');
  await secondary.logout();
  await secondary.clearAuthState();
  assert.equal(primary.isConnected(), true);
  assert.equal(sockets[0].ended, undefined);
  assert.equal(sockets[1].ended, true);
  assert.equal(await fs.readFile(path.join(directory, 'primary', 'keep.txt'), 'utf8'), 'primary auth');
});

test('disconnect during async setup cannot create a late socket', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { create, sockets, authPaths } = await mockedClient(t, gate);
  const client = create('secondary');
  const pending = client.connect();
  while (!authPaths.length) await new Promise(resolve => setTimeout(resolve, 5));
  await client.disconnect();
  release();
  assert.equal(await pending, false);
  assert.equal(sockets.length, 0);
  assert.equal(client.getStatus().manualDisconnect, true);
});
