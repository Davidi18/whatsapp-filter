const fs = require('fs').promises;
const path = require('path');
const logger = require('../utils/logger');

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function createAccounts({ services, settingsPath = path.join(__dirname, '..', 'config', 'baileys-accounts.json'),
  minIntervalMs = Number(process.env.OUTBOUND_MIN_INTERVAL_MS ?? 10000) } = {}) {
  const outbound = require('./outboundGuard').createOutboundGuard({
    filePath: path.join(path.dirname(settingsPath), 'outbound-attempts.json'), minIntervalMs
  });
  if (!services) {
    const primary = require('./baileys');
    services = {
      primary,
      secondary: primary.createBaileysService({
        instance: 'baileys-secondary',
        authDir: path.join(__dirname, '..', 'config', 'baileys_auth_secondary'),
        lidStore: require('./lidStore').createLidStore(path.join(__dirname, '..', 'config', 'lid-map-secondary.json'))
      })
    };
    // The secondary account is for manual outgoing messages. Do not bridge its
    // messages/status into the primary account's filtering or connection state.
    services.secondary.onConnectionChange(update => {
      logger.info('Secondary WhatsApp connection changed', { accountId: 'secondary', status: update.status });
    });
  }
  const ids = ['primary', 'secondary'];
  let settings = {
    primary: { sendingEnabled: true }, // Preserve the existing sending API.
    secondary: { sendingEnabled: false, autoConnect: false }
  };
  let writes = Promise.resolve();
  let stopping = false;
  const operations = new Map();

  function service(id) {
    if (!ids.includes(id)) throw failure(404, 'Unknown WhatsApp account');
    return services[id];
  }
  function enabledService(id) {
    const account = service(id);
    if (!account.isEnabled()) throw failure(409, 'Enable Baileys mode (BAILEYS_ENABLED=true) to connect WhatsApp accounts');
    return account;
  }
  async function load() {
    await outbound.load();
    try {
      const saved = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
      for (const id of ids) {
        if (typeof saved[id]?.sendingEnabled !== 'boolean') throw new Error('Invalid WhatsApp sending settings');
      }
      if (typeof saved.secondary.autoConnect !== 'boolean') throw new Error('Invalid secondary connection setting');
      settings = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // Never silently re-enable sending on corruption.
    }
  }
  function update(id, patch) {
    service(id);
    const operation = writes.then(async () => {
      const next = { ...settings, [id]: { ...settings[id], ...patch } };
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      const temporary = settingsPath + '.tmp';
      await fs.writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
      await fs.rename(temporary, settingsPath);
      settings = next;
      return status(id);
    });
    writes = operation.catch(() => {});
    return operation;
  }
  function status(id) {
    return { ...service(id).getStatus(), id, label: id === 'primary' ? 'Primary number' : 'Second number',
      sendingEnabled: settings[id].sendingEnabled, incomingEnabled: id === 'primary', minSendIntervalMs: outbound.minIntervalMs };
  }
  function serialize(id, operation) {
    service(id);
    const result = (operations.get(id) || Promise.resolve()).then(operation);
    operations.set(id, result.catch(() => {}));
    return result;
  }
  async function setSending(id, value) {
    if (typeof value !== 'boolean') throw failure(400, 'sendingEnabled must be a boolean');
    return update(id, { sendingEnabled: value });
  }
  function connect(id) {
    return serialize(id, async () => {
      if (stopping) throw failure(503, 'Server is shutting down');
      const account = enabledService(id);
      if (id === 'secondary') await update(id, { autoConnect: true });
      if (account.isConnected()) return true;
      return account.connect();
    });
  }
  function disconnect(id, logout = false) {
    return serialize(id, async () => {
      const account = service(id);
      if (id === 'secondary') await update(id, { autoConnect: false });
      if (logout) {
        await account.logout();
        await account.clearAuthState();
      } else {
        await account.disconnect();
      }
    });
  }
  async function send(id, to, message, requestId) {
    if (stopping) throw failure(503, 'Server is shutting down');
    const account = enabledService(id);
    if (!settings[id].sendingEnabled) throw failure(403, 'Sending is disabled for this WhatsApp account');
    if (typeof to !== 'string' || !/^(?:\+?\d{7,15}|\d{7,15}@s\.whatsapp\.net|\d+(?:-\d+)?@g\.us)$/.test(to)) {
      throw failure(400, 'Use a phone number with country code or a valid WhatsApp JID');
    }
    if (typeof message !== 'string' || !message.trim() || message.length > 10000) {
      throw failure(400, 'message must contain 1–10000 characters');
    }
    if (!account.isConnected()) throw failure(409, 'This WhatsApp account is not connected');
    const recipient = to.replace(/^\+/, '').replace(/@s\.whatsapp\.net$/, '');
    return outbound.run({ accountId: id, requestId, to: recipient, message }, () => {
      if (stopping) throw failure(503, 'Server is shutting down');
      if (!settings[id].sendingEnabled) throw failure(403, 'Sending is disabled for this WhatsApp account');
      if (!account.isConnected()) throw failure(409, 'This WhatsApp account is not connected');
    }, () => account.sendMessage(recipient, message));
  }
  async function start() {
    if (settings.secondary.autoConnect && services.secondary.isEnabled()) await connect('secondary');
  }
  async function stop() {
    stopping = true;
    await outbound.drain();
    await Promise.all(ids.map(id => serialize(id, () => services[id].disconnect())));
    await writes;
  }
  return { load, list: () => ids.map(status), status, service, setSending, connect, disconnect, send, start, stop };
}

module.exports = { createAccounts };
