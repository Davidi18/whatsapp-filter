const express = require('express');
const logger = require('../utils/logger');

// Register the same tools against one explicit workspace, without global state.
module.exports = function workspaceRoutes(workspace, baileysAccounts) {
  const { accountId, env, config, validators, saveConfig, statsService, connectionService,
    alertService, webhookService, messageStore, mediaStore, baileysService, eventRouter } = workspace;
  const { isValidPhone, isValidGroupId, isValidContactType, isValidGroupType, isValidName, normalizeGroupId } = validators;
  const BAILEYS_ENABLED = baileysService.isEnabled();
  const VERSION = require('../package.json').version;
  const startedAt = new Date().toISOString();
  const router = express.Router();

  // Dashboard requests identify the selected tab independently of the path.
  // Check before any read or mutation, including on legacy primary routes.
  router.use((req, res, next) => {
    res.set('X-WhatsApp-Account', accountId);
    const { revision } = workspace.routing.describe();
    res.set('X-Routing-Revision', revision);
    const expected = req.get('X-WhatsApp-Account');
    if (expected !== undefined && expected !== accountId) {
      return res.status(409).json({ error: 'Selected WhatsApp account does not match this endpoint' });
    }
    const expectedRevision = req.get('X-Routing-Revision');
    if (workspace.routing.isChanging() || (expectedRevision && expectedRevision !== revision)) {
      return res.status(409).json({ code: 'ROUTING_CHANGED', error: 'The active list changed. Reload before editing.' });
    }
    next();
  });

router.get('/health', (req, res) => {
  const stats = statsService.getStats();
  const connection = connectionService.getState();
  const baileysStatus = baileysService.getStatus();

  // Use Baileys connection status if enabled
  const effectiveConnection = BAILEYS_ENABLED ? {
    status: baileysStatus.status,
    phone: baileysStatus.phoneNumber,
    source: 'baileys'
  } : {
    status: connection.status,
    phone: connection.phoneNumber,
    source: 'evolution'
  };

  res.json({
    status: 'OK',
    version: VERSION,
    uptime: process.uptime(),
    mode: BAILEYS_ENABLED ? 'baileys' : 'evolution',
    connection: effectiveConnection,
    baileys: BAILEYS_ENABLED ? {
      enabled: true,
      status: baileysStatus.status,
      hasQRCode: baileysStatus.hasQRCode
    } : { enabled: false },
    stats: {
      messagesForwarded: stats.totals.messagesForwarded,
      messagesFiltered: stats.totals.messagesFiltered,
      totalContacts: config.allowedNumbers?.length || 0,
      totalGroups: config.allowedGroups?.length || 0
    },
    memory: process.memoryUsage(),
    timestamp: new Date().toISOString()
  });
});

// ============ PROTECTED API ENDPOINTS ============

// Get system status
router.get('/status', (req, res) => {
  const connection = connectionService.getState();
  const webhookHealth = webhookService.getHealth();
  const stats = statsService.getStats();

  res.json({
    connection: {
      status: connection.status,
      lastStatusChange: connection.statusSince,
      instance: connection.instance,
      phoneNumber: connection.phoneNumber
    },
    webhooks: {
      messages: {
        url: webhookHealth.url,
        healthy: webhookHealth.healthy,
        lastSuccess: webhookHealth.lastSuccess,
        consecutiveFailures: webhookHealth.consecutiveFailures
      },
      alerts: {
        url: alertService.getWebhookUrl() || null,
        configured: !!alertService.getWebhookUrl()
      },
      slack: {
        configured: !!env.SLACK_WEBHOOK_URL
      }
    },
    system: {
      version: VERSION,
      uptime: process.uptime(),
      startedAt,
      totalEvents: stats.totals.allEvents
    }
  });
});

// Get statistics
router.get('/stats', (req, res) => {
  res.json(statsService.getStats());
});

// Get recent events
router.get('/events/recent', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const eventType = req.query.event || null;
  const offset = parseInt(req.query.offset) || 0;

  res.json(statsService.getRecentEvents({ limit, eventType, offset }));
});

// Get connection status
router.get('/connection', (req, res) => {
  res.json(connectionService.getState());
});

// Get QR code (supports both Evolution API and Baileys)
router.get('/qrcode', (req, res) => {
  // If Baileys is enabled, prefer Baileys QR code
  if (BAILEYS_ENABLED) {
    const baileysQR = baileysService.getQRCode();
    if (baileysQR.available) {
      return res.json({
        available: true,
        base64: baileysQR.base64,
        source: 'baileys'
      });
    }
  }
  res.json(connectionService.getQRCode());
});

// ============ BAILEYS ENDPOINTS ============

// Get Baileys status
router.get('/baileys/status', (req, res) => {
  res.json(baileysService.getStatus());
});

// Connect Baileys
router.post('/baileys/connect', async (req, res) => {
  if (!BAILEYS_ENABLED) {
    return res.status(400).json({ error: 'Baileys mode is not enabled. Set BAILEYS_ENABLED=true' });
  }

  try {
    const result = await baileysAccounts.connect(accountId);
    res.json({ success: result, message: result ? 'Connecting...' : 'Failed to start connection' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Disconnect Baileys
router.post('/baileys/disconnect', async (req, res) => {
  try {
    await baileysAccounts.disconnect(accountId);
    res.json({ success: true, message: 'Disconnected (session kept - use /api/baileys/connect to resume without a new QR)' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Request pairing code (companion mode - keeps phone notifications active)
router.post('/baileys/pairing-code', async (req, res) => {
  if (!BAILEYS_ENABLED) {
    return res.status(400).json({ error: 'Baileys mode is not enabled' });
  }
  const { phone } = req.body;
  if (!phone) {
    return res.status(400).json({ error: 'Missing required field: phone (digits only, e.g. 972547554964)' });
  }
  try {
    const code = await baileysService.requestPairingCode(phone);
    res.json({ success: true, code, instructions: `Open WhatsApp > Settings > Linked Devices > Link a Device > Link with phone number, enter code: ${code}` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Logout and clear session
router.post('/baileys/logout', async (req, res) => {
  try {
    await baileysAccounts.disconnect(accountId, true);
    res.json({ success: true, message: 'Logged out and session cleared' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Backward-compatible primary sender; governed by the same server-side switch.
router.post('/baileys/send', async (req, res) => {
  try {
    const result = await baileysAccounts.send(accountId, req.body.to, req.body.message, req.get('Idempotency-Key'));
    res.json({ success: true, accountId, messageId: result.key.id, replayed: result.replayed });
  } catch (error) {
    if (error.retryAfterSeconds) res.set('Retry-After', String(error.retryAfterSeconds));
    res.status(error.status || 500).json({ error: error.message, code: error.code, retryAfterSeconds: error.retryAfterSeconds });
  }
});

// List WhatsApp groups the connected account participates in (for import picker)
router.get('/baileys/groups', async (req, res) => {
  if (!BAILEYS_ENABLED) {
    return res.status(400).json({ error: 'Baileys mode is not enabled' });
  }

  try {
    const revision = workspace.routing.describe().revision;
    const waGroups = await baileysService.fetchGroups();
    if (revision !== workspace.routing.describe().revision) {
      res.set('X-Routing-Revision', workspace.routing.describe().revision);
      return res.status(409).json({ code: 'ROUTING_CHANGED', error: 'The active list changed' });
    }
    const authorizedIds = new Set((config.allowedGroups || []).map(g => normalizeGroupId(g.groupId)));

    const groups = waGroups
      .map(g => ({
        groupId: normalizeGroupId(g.id),
        subject: g.subject,
        participants: g.participants,
        alreadyAdded: authorizedIds.has(normalizeGroupId(g.id))
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));

    res.json({ groups, total: groups.length });
  } catch (error) {
    logger.error('Failed to fetch WhatsApp groups', { error: error.message });
    res.status(500).json({ error: error.message });
  }
});

// Get configuration
router.get('/config', (req, res) => {
  // Validators belong to the selected workspace.
  const webhookHealth = webhookService.getHealth();
  res.json({
    accountId,
    routing: workspace.routing.describe(),
    contacts: config.allowedNumbers || [],
    groups: config.allowedGroups || [],
    webhookUrl: config.webhookUrl || '',
    typeWebhooks: config.typeWebhooks || {},
    stats: statsService.getLegacyStats(),
    webhookConfigured: webhookHealth.configured,
    webhookFromEnv: !!env.WEBHOOK_URL,
    types: {
      contact: validators.getValidContactTypes(),
      group: validators.getValidGroupTypes()
    }
  });
});

router.post('/config/list', async (req, res) => {
  try {
    await workspace.routing.change(req.body?.action, req.body?.revision);
    res.set('X-Routing-Revision', workspace.routing.describe().revision);
    res.json({ success: true });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Could not save the list' });
  }
});

// Export configuration as a downloadable backup
router.get('/config/export', (req, res) => {
  const backup = {
    accountId,
    ownerPhone: workspace.routing.describe().phone,
    exportedAt: new Date().toISOString(),
    version: VERSION,
    allowedNumbers: config.allowedNumbers || [],
    allowedGroups: config.allowedGroups || [],
    typeWebhooks: config.typeWebhooks || {},
    customContactTypes: config.customContactTypes || [],
    customGroupTypes: config.customGroupTypes || []
  };

  const filename = `whatsapp-filter-${accountId}-backup-${new Date().toISOString().slice(0, 10)}.json`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(backup);
});

// Import configuration from a backup (merge by default, replace with mode=replace)
router.post('/config/import', async (req, res) => {
  try {
    // Validators belong to the selected workspace.
    const { allowedNumbers, allowedGroups, typeWebhooks, customContactTypes, customGroupTypes, mode } = req.body;
    const replace = mode === 'replace';

    // Apply custom types first so imported entries using them pass validation
    if (Array.isArray(customContactTypes)) {
      config.customContactTypes = customContactTypes
        .filter(t => typeof t === 'string' && t.length >= 2 && t.length <= 20)
        .map(t => t.toUpperCase());
    }
    if (Array.isArray(customGroupTypes)) {
      config.customGroupTypes = customGroupTypes
        .filter(t => typeof t === 'string' && t.length >= 2 && t.length <= 20)
        .map(t => t.toUpperCase());
    }
    validators.setCustomTypes(config.customContactTypes || [], config.customGroupTypes || []);

    const results = { contacts: { added: 0, skipped: 0 }, groups: { added: 0, skipped: 0 } };

    if (Array.isArray(allowedNumbers)) {
      if (replace) config.allowedNumbers = [];
      for (const c of allowedNumbers) {
        if (!c || !isValidPhone(c.phone || '') || !isValidName(c.name || '') || !isValidContactType(c.type)) {
          results.contacts.skipped++;
          continue;
        }
        if (config.allowedNumbers.some(existing => existing.phone === c.phone)) {
          results.contacts.skipped++;
          continue;
        }
        config.allowedNumbers.push({ phone: c.phone, name: c.name, type: c.type });
        results.contacts.added++;
      }
    }

    if (Array.isArray(allowedGroups)) {
      if (replace) config.allowedGroups = [];
      if (!config.allowedGroups) config.allowedGroups = [];
      for (const g of allowedGroups) {
        const groupId = normalizeGroupId(g?.groupId || '');
        if (!g || !isValidGroupId(groupId) || !isValidName(g.name || '') || !isValidGroupType(g.type)) {
          results.groups.skipped++;
          continue;
        }
        if (config.allowedGroups.some(existing => normalizeGroupId(existing.groupId) === groupId)) {
          results.groups.skipped++;
          continue;
        }
        config.allowedGroups.push({ groupId, name: g.name, type: g.type });
        results.groups.added++;
      }
    }

    if (typeWebhooks && typeof typeWebhooks === 'object') {
      const cleaned = replace ? {} : { ...(config.typeWebhooks || {}) };
      for (const [type, url] of Object.entries(typeWebhooks)) {
        if (url && typeof url === 'string' && url.trim()) {
          try {
            new URL(url);
            cleaned[type] = url.trim();
          } catch {
            // skip invalid URLs
          }
        }
      }
      config.typeWebhooks = cleaned;
      webhookService.setTypeWebhooks(cleaned);
    }

    eventRouter.setConfig(config);
    await saveConfig();

    logger.info('Configuration imported', { mode: replace ? 'replace' : 'merge', ...results });
    res.json({ success: true, mode: replace ? 'replace' : 'merge', results });
  } catch (error) {
    logger.error('Failed to import config', { error: error.message });
    res.status(500).json({ error: 'Failed to import configuration' });
  }
});

// Update webhook URL
router.post('/webhook', async (req, res) => {
  try {
    // Check if webhook is locked by environment variable
    if (env.WEBHOOK_URL) {
      return res.status(403).json({
        error: 'Webhook URL is set via environment variable and cannot be changed from UI',
        source: 'env'
      });
    }

    const { url } = req.body;

    // Validate URL format (allow empty to clear)
    if (url && typeof url === 'string' && url.trim()) {
      try {
        new URL(url);
      } catch {
        return res.status(400).json({ error: 'Invalid URL format' });
      }
    }

    const webhookUrl = url?.trim() || '';
    config.webhookUrl = webhookUrl;
    webhookService.init(webhookUrl);
    await saveConfig();

    logger.info('Webhook URL updated', { configured: !!webhookUrl });

    res.json({
      success: true,
      configured: !!webhookUrl,
      url: webhookUrl
    });
  } catch (error) {
    logger.error('Failed to update webhook URL', { error: error.message });
    res.status(500).json({ error: 'Failed to update webhook URL' });
  }
});

// Test webhook connection
router.post('/webhook/test', async (req, res) => {
  try {
    const { entityType } = req.body;
    const result = await webhookService.test(entityType);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get/Set type-specific webhooks with coverage analysis
router.get('/webhooks/types', (req, res) => {
  // Validators belong to the selected workspace.

  // Analyze which groups/contacts have webhooks
  const groupTypes = [...new Set((config.allowedGroups || []).map(g => g.type))];
  const contactTypes = [...new Set((config.allowedNumbers || []).map(c => c.type))];

  const groupCoverage = groupTypes.map(type => ({
    type,
    hasWebhook: !!webhookService.getWebhookForType(type),
    count: (config.allowedGroups || []).filter(g => g.type === type).length
  }));

  const contactCoverage = contactTypes.map(type => ({
    type,
    hasWebhook: !!webhookService.getWebhookForType(type),
    count: (config.allowedNumbers || []).filter(c => c.type === type).length
  }));

  res.json({
    typeWebhooks: config.typeWebhooks || {},
    defaultWebhook: webhookService.getUrl(),
    availableTypes: {
      contact: validators.getValidContactTypes(),
      group: validators.getValidGroupTypes()
    },
    coverage: {
      groups: groupCoverage,
      contacts: contactCoverage,
      missingWebhooks: {
        groups: groupCoverage.filter(c => !c.hasWebhook && c.count > 0).map(c => c.type),
        contacts: contactCoverage.filter(c => !c.hasWebhook && c.count > 0).map(c => c.type)
      }
    }
  });
});

router.post('/webhooks/types', async (req, res) => {
  try {
    const { typeWebhooks } = req.body;

    if (!typeWebhooks || typeof typeWebhooks !== 'object') {
      return res.status(400).json({ error: 'Invalid typeWebhooks format' });
    }

    // Validate URLs
    for (const [type, url] of Object.entries(typeWebhooks)) {
      if (url && typeof url === 'string' && url.trim()) {
        try {
          new URL(url);
        } catch {
          return res.status(400).json({ error: `Invalid URL for type ${type}` });
        }
      }
    }

    // Filter out empty URLs
    const cleanedWebhooks = {};
    for (const [type, url] of Object.entries(typeWebhooks)) {
      if (url && typeof url === 'string' && url.trim()) {
        cleanedWebhooks[type] = url.trim();
      }
    }

    config.typeWebhooks = cleanedWebhooks;
    webhookService.setTypeWebhooks(cleanedWebhooks);
    await saveConfig();

    logger.info('Type webhooks updated', { types: Object.keys(cleanedWebhooks) });

    res.json({
      success: true,
      typeWebhooks: cleanedWebhooks
    });
  } catch (error) {
    logger.error('Failed to update type webhooks', { error: error.message });
    res.status(500).json({ error: 'Failed to update type webhooks' });
  }
});

// Custom types management
router.get('/types', (req, res) => {
  // Validators belong to the selected workspace.
  res.json({
    contactTypes: {
      default: validators.DEFAULT_CONTACT_TYPES,
      custom: config.customContactTypes || []
    },
    groupTypes: {
      default: validators.DEFAULT_GROUP_TYPES,
      custom: config.customGroupTypes || []
    }
  });
});

router.post('/types', async (req, res) => {
  try {
    // Validators belong to the selected workspace.
    const { customContactTypes, customGroupTypes } = req.body;

    // Validate types are arrays of strings
    if (customContactTypes !== undefined) {
      if (!Array.isArray(customContactTypes)) {
        return res.status(400).json({ error: 'customContactTypes must be an array' });
      }
      for (const type of customContactTypes) {
        if (typeof type !== 'string' || type.length < 2 || type.length > 20) {
          return res.status(400).json({ error: 'Type names must be 2-20 characters' });
        }
      }
      config.customContactTypes = customContactTypes.map(t => t.toUpperCase());
    }

    if (customGroupTypes !== undefined) {
      if (!Array.isArray(customGroupTypes)) {
        return res.status(400).json({ error: 'customGroupTypes must be an array' });
      }
      for (const type of customGroupTypes) {
        if (typeof type !== 'string' || type.length < 2 || type.length > 20) {
          return res.status(400).json({ error: 'Type names must be 2-20 characters' });
        }
      }
      config.customGroupTypes = customGroupTypes.map(t => t.toUpperCase());
    }

    // Update validators
    validators.setCustomTypes(config.customContactTypes, config.customGroupTypes);
    const savedTypes = { contactTypes: validators.getValidContactTypes(), groupTypes: validators.getValidGroupTypes() };
    await saveConfig();

    logger.info('Custom types updated', { customContactTypes, customGroupTypes });
    res.json({ success: true, ...savedTypes });
  } catch (error) {
    logger.error('Failed to update custom types', { error: error.message });
    res.status(500).json({ error: 'Failed to update custom types' });
  }
});

// Update contacts (replace all)
router.post('/contacts', async (req, res) => {
  try {
    const { contacts } = req.body;

    if (!Array.isArray(contacts)) {
      return res.status(400).json({ error: 'Invalid contacts format' });
    }

    // Validate contacts
    for (const contact of contacts) {
      if (!contact.phone || !contact.name || !contact.type) {
        return res.status(400).json({ error: 'Missing required fields' });
      }
    }

    config.allowedNumbers = contacts;
    eventRouter.setConfig(config);
    await saveConfig();

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update contacts' });
  }
});

// Add single contact
router.post('/contacts/add', async (req, res) => {
  try {
    const { phone, name, type } = req.body;

    if (!phone || !name || !type) {
      return res.status(400).json({ error: 'Missing required fields: phone, name, type' });
    }

    if (!isValidPhone(phone)) {
      return res.status(400).json({ error: 'Invalid phone format. Use country code + number (e.g., 972547554964)' });
    }

    if (!isValidName(name)) {
      return res.status(400).json({ error: 'Name must be 2-50 characters' });
    }

    if (!isValidContactType(type)) {
      return res.status(400).json({ error: 'Invalid type. Must be: PERSONAL, BUSINESS, VIP, or TEMP' });
    }

    if (config.allowedNumbers.some(c => c.phone === phone)) {
      return res.status(409).json({ error: 'Contact already exists' });
    }

    const newContact = { phone, name, type };
    config.allowedNumbers.push(newContact);
    eventRouter.setConfig(config);
    await saveConfig();

    res.json({ success: true, contact: newContact });
  } catch (error) {
    logger.error('Failed to add contact', { error: error.message });
    res.status(500).json({ error: 'Failed to add contact' });
  }
});

// Get single contact
router.get('/contacts/:phone', (req, res) => {
  const phone = req.params.phone;
  const contact = config.allowedNumbers.find(c => c.phone === phone);

  if (!contact) {
    return res.status(404).json({ error: 'Contact not found' });
  }

  res.json({ success: true, contact });
});

// Update single contact
router.put('/contacts/:phone', async (req, res) => {
  try {
    const phone = req.params.phone;
    const { name, type } = req.body;

    const contactIndex = config.allowedNumbers.findIndex(c => c.phone === phone);
    if (contactIndex === -1) {
      return res.status(404).json({ error: 'Contact not found' });
    }

    const contact = config.allowedNumbers[contactIndex];

    if (name !== undefined) {
      if (!isValidName(name)) {
        return res.status(400).json({ error: 'Name must be 2-50 characters' });
      }
      contact.name = name;
    }

    if (type !== undefined) {
      if (!isValidContactType(type)) {
        return res.status(400).json({ error: 'Invalid type. Must be: PERSONAL, BUSINESS, VIP, or TEMP' });
      }
      contact.type = type;
    }

    eventRouter.setConfig(config);
    await saveConfig();
    res.json({ success: true, contact });
  } catch (error) {
    logger.error('Failed to update contact', { error: error.message });
    res.status(500).json({ error: 'Failed to update contact' });
  }
});

// Delete single contact
router.delete('/contacts/:phone', async (req, res) => {
  try {
    const phone = req.params.phone;
    const contactIndex = config.allowedNumbers.findIndex(c => c.phone === phone);

    if (contactIndex === -1) {
      return res.status(404).json({ error: 'Contact not found' });
    }

    const removedContact = config.allowedNumbers.splice(contactIndex, 1)[0];
    eventRouter.setConfig(config);
    await saveConfig();

    res.json({ success: true, removed: removedContact });
  } catch (error) {
    logger.error('Failed to remove contact', { error: error.message });
    res.status(500).json({ error: 'Failed to remove contact' });
  }
});

// ============ GROUP ENDPOINTS ============

// Get all groups with webhook status
router.get('/groups', (req, res) => {
  const groupsWithWebhook = (config.allowedGroups || []).map(group => {
    const webhookForType = webhookService.getWebhookForType(group.type);
    return {
      ...group,
      webhookConfigured: !!webhookForType,
      webhookUrl: webhookForType || null
    };
  });
  res.json({ groups: groupsWithWebhook });
});

// Add group
router.post('/groups/add', async (req, res) => {
  try {
    let { groupId, name, type } = req.body;

    if (!groupId || !name) {
      return res.status(400).json({ error: 'Missing required fields: groupId, name' });
    }

    // Remove @g.us suffix if present
    groupId = normalizeGroupId(groupId);

    // Default type if not provided
    type = type || 'GENERAL';

    if (!isValidGroupId(groupId)) {
      return res.status(400).json({ error: 'Invalid group ID format' });
    }

    if (!isValidName(name)) {
      return res.status(400).json({ error: 'Name must be 2-50 characters' });
    }

    if (!isValidGroupType(type)) {
      return res.status(400).json({ error: 'Invalid group type' });
    }

    if (!config.allowedGroups) {
      config.allowedGroups = [];
    }

    if (config.allowedGroups.some(g => normalizeGroupId(g.groupId) === groupId)) {
      return res.status(409).json({ error: 'Group already exists' });
    }

    const newGroup = { groupId, name, type };
    config.allowedGroups.push(newGroup);
    eventRouter.setConfig(config);
    await saveConfig();

    // Check if webhook is configured for this type
    const webhookForType = webhookService.getWebhookForType(type);
    const hasWebhook = !!webhookForType;

    res.json({
      success: true,
      group: newGroup,
      webhookConfigured: hasWebhook,
      webhookUrl: hasWebhook ? webhookForType : null
    });
  } catch (error) {
    logger.error('Failed to add group', { error: error.message });
    res.status(500).json({ error: 'Failed to add group' });
  }
});

// Update group
router.put('/groups/:groupId', async (req, res) => {
  try {
    const groupId = normalizeGroupId(req.params.groupId);
    const { name, type } = req.body;

    if (!config.allowedGroups) {
      return res.status(404).json({ error: 'Group not found' });
    }

    const groupIndex = config.allowedGroups.findIndex(g => normalizeGroupId(g.groupId) === groupId);
    if (groupIndex === -1) {
      return res.status(404).json({ error: 'Group not found' });
    }

    if (name !== undefined) {
      if (!isValidName(name)) {
        return res.status(400).json({ error: 'Name must be 2-50 characters' });
      }
      config.allowedGroups[groupIndex].name = name;
    }

    if (type !== undefined) {
      if (!isValidGroupType(type)) {
        return res.status(400).json({ error: 'Invalid group type' });
      }
      config.allowedGroups[groupIndex].type = type;
    }

    const group = config.allowedGroups[groupIndex];
    eventRouter.setConfig(config);
    await saveConfig();
    res.json({ success: true, group });
  } catch (error) {
    logger.error('Failed to update group', { error: error.message });
    res.status(500).json({ error: 'Failed to update group' });
  }
});

// Delete group
router.delete('/groups/:groupId', async (req, res) => {
  try {
    const groupId = normalizeGroupId(req.params.groupId);

    if (!config.allowedGroups) {
      return res.status(404).json({ error: 'Group not found' });
    }

    const groupIndex = config.allowedGroups.findIndex(g => normalizeGroupId(g.groupId) === groupId);
    if (groupIndex === -1) {
      return res.status(404).json({ error: 'Group not found' });
    }

    const removedGroup = config.allowedGroups.splice(groupIndex, 1)[0];
    eventRouter.setConfig(config);
    await saveConfig();

    res.json({ success: true, removed: removedGroup });
  } catch (error) {
    logger.error('Failed to remove group', { error: error.message });
    res.status(500).json({ error: 'Failed to remove group' });
  }
});

// ============ TEST ENDPOINTS ============

// Test webhook
router.post('/test-webhook', async (req, res) => {
  const result = await webhookService.test();

  if (result.success) {
    res.json({ success: true, message: 'Webhook test successful' });
  } else {
    res.status(500).json({
      success: false,
      error: 'Webhook test failed',
      details: result.error
    });
  }
});

// Alert channels status (for UI)
router.get('/alerts/status', (req, res) => {
  const stats = statsService.getStats();
  res.json({
    channels: alertService.getChannels(),
    stats: stats.alerts
  });
});

// Update alerts webhook settings (URL, bearer token, payload format)
router.post('/alerts/webhook', async (req, res) => {
  try {
    if (env.ALERTS_WEBHOOK_URL) {
      return res.status(403).json({
        error: 'Alerts webhook is set via environment variable and cannot be changed from UI',
        source: 'env'
      });
    }

    const { url, token, format } = req.body;

    // Validate URL format (allow empty to clear)
    if (url && typeof url === 'string' && url.trim()) {
      try {
        new URL(url);
      } catch {
        return res.status(400).json({ error: 'Invalid URL format' });
      }
    }

    if (format !== undefined && !['generic', 'aos'].includes(String(format).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid format. Must be: generic or aos' });
    }

    // token/format are only updated when provided; url is always applied
    alertService.setWebhookConfig({
      url: url?.trim() || '',
      token: token !== undefined ? String(token) : undefined,
      format: format !== undefined ? String(format).toLowerCase() : undefined
    });
    await saveConfig();

    const saved = alertService.getWebhookConfig();
    logger.info('Alerts webhook updated', {
      configured: !!saved.url,
      format: saved.format,
      hasToken: !!saved.token
    });

    res.json({ success: true, configured: !!saved.url, url: saved.url, format: saved.format, hasToken: !!saved.token });
  } catch (error) {
    logger.error('Failed to update alerts webhook', { error: error.message });
    res.status(500).json({ error: 'Failed to update alerts webhook' });
  }
});

// Test alerts
router.post('/test-alert', async (req, res) => {
  const result = await alertService.test();

  if (result.sent) {
    res.json({ success: true, message: 'Alert test sent' });
  } else {
    res.status(result.reason === 'no_channels_configured' ? 400 : 500).json({
      success: false,
      error: 'Alert test failed',
      details: result.reason || result.error
    });
  }
});

// ============ MESSAGE STORAGE ENDPOINTS ============

// Get messages for a phone number
router.get('/messages', (req, res) => {
  const { phone, limit, offset } = req.query;

  if (!phone) {
    return res.status(400).json({ error: 'Missing required parameter: phone' });
  }

  const result = messageStore.getMessages(phone, {
    limit: parseInt(limit) || 50,
    offset: parseInt(offset) || 0
  });

  res.json(result);
});

// Get all phones with stored messages
router.get('/messages/phones', (req, res) => {
  const phones = messageStore.getPhones();
  res.json({ phones });
});

// Get message store stats
router.get('/messages/stats', (req, res) => {
  res.json(messageStore.getStats());
});

// Delete messages for a phone number
router.delete('/messages/:phone', async (req, res) => {
  const { phone } = req.params;
  const count = messageStore.deleteMessages(phone);

  if (count === 0) {
    return res.status(404).json({ error: 'No messages found for this phone' });
  }

  await messageStore.save();
  res.json({ success: true, deleted: count });
});

// ============ MEDIA ENDPOINTS ============

// Get media stats (must be registered before /api/media/:id)
router.get('/media/stats', (req, res) => {
  res.json(mediaStore.getStats());
});

// Serve media file by ID
router.get('/media/:id', async (req, res) => {
  const media = mediaStore.getMedia(req.params.id);
  if (!media) {
    return res.status(404).json({ error: 'Media not found' });
  }

  try {
    res.set('Content-Type', media.mimeType);
    res.set('Cache-Control', 'private, no-store');
    const fs = require('fs');
    const stream = fs.createReadStream(media.filePath);
    stream.on('error', () => res.status(404).json({ error: 'Media file missing' }));
    stream.pipe(res);
  } catch (error) {
    res.status(500).json({ error: 'Failed to serve media' });
  }
});


return router;
};
