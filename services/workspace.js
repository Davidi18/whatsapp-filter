const fs = require('node:fs/promises');
const path = require('node:path');
const logger = require('../utils/logger');
const { createJsonWriter } = require('../utils/atomicJson');
const { createRoutingProfiles } = require('./routingProfiles');

// Destination settings never inherit from the primary account. The existing
// SECONDARY_WEBHOOK_URL is a mirror of the primary webhook, not another phone.
function environmentFor(accountId) {
  if (accountId === 'primary') return process.env;
  const env = { ...process.env, INSTANCE_NAME: 'secondary', ENABLE_MENTION_DETECTION: 'false' };
  for (const key of ['WEBHOOK_URL', 'SECONDARY_WEBHOOK_URL', 'ALERTS_WEBHOOK_URL',
    'ALERTS_WEBHOOK_TOKEN', 'ALERTS_WEBHOOK_FORMAT', 'SLACK_WEBHOOK_URL',
    'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'MENTION_WEBHOOK_URL', 'MENTION_API_KEY']) delete env[key];
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('SECONDARY_ACCOUNT_')) env[key.slice('SECONDARY_ACCOUNT_'.length)] = value;
  }
  return env;
}

function createWorkspace({ accountId, baileysService, mediaStore,
  directory = path.join(__dirname, '..', 'config', ...(accountId === 'primary' ? [] : ['accounts', accountId])),
  env = environmentFor(accountId), useLegacyServices = accountId === 'primary' } = {}) {
  if (!['primary', 'secondary'].includes(accountId)) throw new Error('Unknown WhatsApp workspace');
  const statsService = useLegacyServices ? require('./stats') : require('./stats').createStatsService({ filePath: path.join(directory, 'stats.json') });
  const messageStore = useLegacyServices ? require('./messageStore') : require('./messageStore').createMessageStore({ filePath: path.join(directory, 'messages.json') });
  mediaStore ||= useLegacyServices ? require('./mediaStore') : require('./mediaStore').createMediaStore({ directory: path.join(directory, 'media'), indexFile: path.join(directory, 'media_index.json') });
  const connectionService = useLegacyServices ? require('./connection') : require('./connection').createConnectionService({ env });
  const alertService = useLegacyServices ? require('./alerts') : require('./alerts').createAlertService({ env, statsService });
  const webhookService = useLegacyServices ? require('./webhook') : require('./webhook').createWebhookService({ env, alertService });
  const validators = require('../utils/validators').createValidators();
  const configPath = path.join(directory, 'contacts.json');
  const writeConfig = createJsonWriter(configPath);
  const config = {
    webhookUrl: env.WEBHOOK_URL,
    allowedNumbers: [],
    allowedGroups: [],
    stats: { totalMessages: 0, filteredMessages: 0, allowedMessages: 0 }
  };
  const routing = createRoutingProfiles({ config, env, validators, webhookService, persist: saveConfig });
  const dependencies = { env, statsService, connectionService, alertService, webhookService, messageStore,
    getRoutingRevision: () => routing.describe().revision };
  const eventRouter = require('../handlers/index').createEventRouter({
    accountId,
    messageHandler: require('../handlers/messages').createMessageHandler(dependencies),
    connectionHandler: require('../handlers/connection').createConnectionHandler(dependencies),
    groupHandler: require('../handlers/groups').createGroupHandler(dependencies),
    genericHandler: require('../handlers/generic').createGenericHandler(dependencies)
  });
  const baileysEvents = require('../handlers/baileysEvents').createBaileysEvents({
    ...dependencies, eventRouter, baileysService, bindRouting: routing.bind
  });

// Load configuration
async function loadConfig() {

  try {
    const data = await fs.readFile(configPath, 'utf8');
    const savedConfig = JSON.parse(data);

    routing.load(savedConfig);

    // Alerts webhook: env takes precedence over saved config
    alertService.setWebhookConfig({
      url: savedConfig.alertsWebhookUrl,
      token: savedConfig.alertsWebhookToken,
      format: savedConfig.alertsWebhookFormat
    });

    // Import legacy stats
    if (savedConfig.stats) {
      statsService.importLegacy(savedConfig.stats);
    }

    logger.info('Configuration loaded', {
      contacts: config.allowedNumbers?.length || 0,
      groups: config.allowedGroups?.length || 0,
      webhookConfigured: !!config.webhookUrl,
      typeWebhooks: Object.keys(config.typeWebhooks).length,
      customTypes: config.customContactTypes.length + config.customGroupTypes.length,
      webhookSource: env.WEBHOOK_URL ? 'env' : (savedConfig.webhookUrl ? 'config' : 'none')
    });
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`Cannot load ${accountId} configuration: ${error.message}`);
    } else {
      logger.info('No existing config found, using defaults');
    }
    routing.load({});
  }

  // Set config for event router
  eventRouter.setConfig(config);
}

// Save configuration
async function saveConfig() {
  try {

    // The atomic writer captures this snapshot synchronously and creates its directory.
    const configToSave = {
      ...routing.serialize(),
      stats: statsService.getLegacyStats()
    };

    // Same for the alerts webhook (persist only fields not locked by env)
    const alertsWebhook = alertService.getWebhookConfig();
    if (!env.ALERTS_WEBHOOK_URL && alertsWebhook.url) {
      configToSave.alertsWebhookUrl = alertsWebhook.url;
    }
    if (!env.ALERTS_WEBHOOK_TOKEN && alertsWebhook.token) {
      configToSave.alertsWebhookToken = alertsWebhook.token;
    }
    if (!env.ALERTS_WEBHOOK_FORMAT && alertsWebhook.format !== 'generic') {
      configToSave.alertsWebhookFormat = alertsWebhook.format;
    }

    await writeConfig(configToSave);
    logger.debug('Configuration saved');
  } catch (error) {
    logger.error('Failed to save config', { accountId, error: error.message });
    throw error;
  }
}


  async function load() {
    await fs.mkdir(directory, { recursive: true });
    await loadConfig();
    await statsService.load();
    await messageStore.load();
    await mediaStore.init();
  }
  function start() {
    statsService.startAutoSave();
    messageStore.startAutoSave();
    baileysEvents.initialize();
  }
  async function save() {
    statsService.stopAutoSave();
    messageStore.stopAutoSave();
    await Promise.all([saveConfig(), statsService.save(), messageStore.save()]);
  }
  return { accountId, env, config, routing, validators, saveConfig, load, start, save,
    statsService, messageStore, mediaStore, connectionService, alertService,
    webhookService, eventRouter, baileysService, baileysEvents };
}

module.exports = { createWorkspace, environmentFor };
