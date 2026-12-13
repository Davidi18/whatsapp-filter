/**
 * WhatsApp Filter Server v2.0
 * Multi-event support with intelligent routing, alerts, and detailed logging
 */

const express = require('express');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');

const secondaryMediaStore = require('./services/mediaStore').createMediaStore({
  directory: path.join(__dirname, 'config', 'accounts', 'secondary', 'media'),
  indexFile: path.join(__dirname, 'config', 'accounts', 'secondary', 'media_index.json')
});
const baileysAccounts = require('./services/baileysAccounts').createAccounts({ secondaryMediaStore });
const { createWorkspace } = require('./services/workspace');
const primaryWorkspace = createWorkspace({ accountId: 'primary', baileysService: baileysAccounts.service('primary') });
const secondaryWorkspace = createWorkspace({ accountId: 'secondary', baileysService: baileysAccounts.service('secondary'), mediaStore: secondaryMediaStore });
const workspaces = [primaryWorkspace, secondaryWorkspace];
const { config, statsService, connectionService, alertService, webhookService,
  baileysService, eventRouter, baileysEvents } = primaryWorkspace;

// Utils
const logger = require('./utils/logger');

const app = express();
app.set('trust proxy', 1); // Trust first proxy (nginx, Cloudflare, etc.)
const PORT = process.env.PORT || 3000;
const VERSION = require('./package.json').version;
const BAILEYS_ENABLED = process.env.BAILEYS_ENABLED === 'true';

// Validate required environment variables
// WEBHOOK_URL is optional if Baileys mode is enabled (can work standalone)
if (!process.env.WEBHOOK_URL && !BAILEYS_ENABLED) {
  console.error('WEBHOOK_URL environment variable is required (or enable BAILEYS_ENABLED=true)');
  process.exit(1);
}

if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD) {
  console.error('ADMIN_USERNAME and ADMIN_PASSWORD environment variables are required');
  process.exit(1);
}

// Security middleware
app.use(helmet({
  contentSecurityPolicy: false // For retro UI styling
}));

// Agent credentials and parsing are independent of the admin API. Mount before
// general CORS/JSON middleware; retain the application's optional IP whitelist.
app.use('/mcp', ipWhitelist, require('./handlers/mcpRoutes')({ accounts: baileysAccounts, workspaces }));

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Session token store (in-memory)
const sessions = new Map();
const SESSION_EXPIRY = 24 * 60 * 60 * 1000; // 24 hours

// Generate secure session token
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Clean expired sessions periodically
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (now > session.expiresAt) {
      sessions.delete(token);
    }
  }
}, 60 * 60 * 1000); // Clean every hour

// Authentication middleware (supports both Basic Auth and Bearer token)
function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;

  if (!auth) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  // Bearer token authentication
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7);
    const session = sessions.get(token);

    if (session && Date.now() < session.expiresAt) {
      session.lastActivity = Date.now();
      req.user = session.username;
      return next();
    }
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  // Basic authentication (fallback for API clients)
  if (auth.startsWith('Basic ')) {
    const credentials = Buffer.from(auth.slice(6), 'base64').toString().split(':');
    const [username, password] = credentials;

    if (username === process.env.ADMIN_USERNAME && password === process.env.ADMIN_PASSWORD) {
      req.user = username;
      return next();
    }
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  return res.status(401).json({ error: 'Invalid authentication method' });
}

// IP whitelist middleware (optional)
function ipWhitelist(req, res, next) {
  const allowedIPs = process.env.ALLOWED_IPS?.split(',') || [];

  if (allowedIPs.length === 0) {
    return next(); // No IP restriction
  }

  const clientIP = req.ip || req.connection.remoteAddress;
  const isAllowed = allowedIPs.some(allowedIP => {
    if (allowedIP.includes('/')) {
      // CIDR notation support (basic)
      const [network, mask] = allowedIP.split('/');
      return clientIP.startsWith(network.split('.').slice(0, Math.floor(mask / 8)).join('.'));
    }
    return clientIP === allowedIP;
  });

  if (!isAllowed) {
    return res.status(403).json({ error: 'IP not allowed' });
  }

  next();
}

// Rate limiting:
// - strict on login (brute-force protection)
// - generous on the admin API (the dashboard polls several endpoints every 5s,
//   and multiple open tabs previously exhausted the old global 100/min limit,
//   silently freezing the Recent Events feed with 429s)
// - NONE on /filter: that's where messages arrive - rate limiting it drops messages
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Too many login attempts, try again later' }
});
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 600,
  message: { error: 'Too many requests' }
});
app.use('/auth/login', loginLimiter);
app.use('/api', apiLimiter);

// Admin API responses must never be cached by proxies/CDNs -
// a cached response makes the dashboard look frozen
app.use(['/api', '/health', '/auth'], (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Apply authentication and IP whitelist to admin routes
app.use('/api', authMiddleware);
app.use('/', ipWhitelist);
app.use('/api/baileys/accounts', require('./handlers/accountRoutes')(baileysAccounts, workspaces));

// ============ AUTH ENDPOINTS (PUBLIC) ============

// Login endpoint
app.post('/auth/login', (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  if (username === process.env.ADMIN_USERNAME && password === process.env.ADMIN_PASSWORD) {
    const token = generateToken();
    const expiresAt = Date.now() + SESSION_EXPIRY;

    sessions.set(token, {
      username,
      createdAt: Date.now(),
      expiresAt,
      lastActivity: Date.now()
    });

    logger.info('User logged in', { username });

    return res.json({
      success: true,
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      username
    });
  }

  logger.warn('Failed login attempt', { username });
  return res.status(401).json({ error: 'Invalid credentials' });
});

// Logout endpoint
app.post('/auth/logout', (req, res) => {
  const auth = req.headers.authorization;

  if (auth && auth.startsWith('Bearer ')) {
    const token = auth.slice(7);
    if (sessions.has(token)) {
      const session = sessions.get(token);
      logger.info('User logged out', { username: session.username });
      sessions.delete(token);
    }
  }

  res.json({ success: true });
});

// Verify token endpoint
app.get('/auth/verify', (req, res) => {
  const auth = req.headers.authorization;

  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ valid: false });
  }

  const token = auth.slice(7);
  const session = sessions.get(token);

  if (session && Date.now() < session.expiresAt) {
    return res.json({
      valid: true,
      username: session.username,
      expiresAt: new Date(session.expiresAt).toISOString()
    });
  }

  return res.status(401).json({ valid: false });
});

// Serve static files
app.use(express.static('public', {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.set('Cache-Control', 'no-cache');
    }
  }
}));

// ============ PUBLIC ENDPOINTS ============

// Health check (no auth required)
app.get('/health', (req, res) => {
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

// Lean connection status for external dashboards (e.g. Agency-OS connection dot).
// No auth so a browser widget can poll it directly; CORS is already open.
app.get('/health/connection', (req, res) => {
  const state = connectionService.getState();
  const baileysStatus = BAILEYS_ENABLED ? baileysService.getStatus() : null;
  const status = baileysStatus ? baileysStatus.status : state.status;

  res.json({
    connected: status === 'connected',
    status,
    reconnecting: baileysStatus
      ? !!(baileysStatus.reconnectScheduled || baileysStatus.slowRetryMode)
      : status === 'connecting',
    // true = automatic recovery can't help, the device link must be re-paired
    requiresRepair: baileysStatus ? !!baileysStatus.requiresRepair : false,
    phoneNumber: (baileysStatus && baileysStatus.phoneNumber) || state.phoneNumber,
    since: state.statusSince,
    instance: state.instance,
    source: BAILEYS_ENABLED ? 'baileys' : 'evolution',
    timestamp: new Date().toISOString()
  });
});

// API Documentation
app.get('/docs', (req, res) => {
  res.json({
    title: 'WhatsApp Filter API Documentation',
    version: VERSION,
    base_url: req.protocol + '://' + req.get('host'),
    authentication: 'Basic Auth required for all /api/* endpoints',
    endpoints: {
      'GET /health': {
        description: 'System health check with connection status',
        auth_required: false
      },
      'GET /health/connection': {
        description: 'Lean connection status for external dashboards (connected, status, since)',
        auth_required: false
      },
      'GET /api/status': {
        description: 'Detailed system status',
        auth_required: true
      },
      'GET /api/stats': {
        description: 'Event statistics',
        auth_required: true
      },
      'GET /api/events/recent': {
        description: 'Recent events log',
        auth_required: true,
        query_params: { limit: 'number (default 50)', event: 'event type filter' }
      },
      'GET /api/connection': {
        description: 'Connection status and history',
        auth_required: true
      },
      'GET /api/qrcode': {
        description: 'Get QR code if available',
        auth_required: true
      },
      'GET /api/config': {
        description: 'Get all contacts and groups',
        auth_required: true
      },
      'POST /api/contacts/add': {
        description: 'Add single contact',
        auth_required: true
      },
      'POST /api/groups/add': {
        description: 'Add group',
        auth_required: true
      },
      'POST /api/test-webhook': {
        description: 'Test webhook connection',
        auth_required: true
      },
      'POST /api/test-alert': {
        description: 'Test alert system',
        auth_required: true
      },
      'POST /filter': {
        description: 'Fallback filter endpoint (auto-detects event)',
        auth_required: false
      },
      'POST /filter/:event': {
        description: 'Event-specific filter endpoint',
        auth_required: false
      }
    },
    supported_events: eventRouter.getSupportedEvents(),
    contact_types: ['PERSONAL', 'BUSINESS', 'VIP', 'TEMP']
  });
});

// ============ FILTER ENDPOINTS (NO AUTH) ============

// Main filter endpoint with event type
app.post('/filter/:event', async (req, res) => {
  try {
    // Normalize event name: messages-upsert -> MESSAGES_UPSERT
    const event = req.params.event.toUpperCase().replace(/-/g, '_');
    const payload = req.body;

    await eventRouter.routeEvent(event, payload, req);

    // Auto-save every 100 messages
    const stats = statsService.getStats();
    if (stats.totals.allEvents % 100 === 0) {
      await saveConfig();
    }

    res.status(200).send('OK');
  } catch (error) {
    logger.error('Filter error', { error: error.message });
    res.status(500).send('Error');
  }
});

// Fallback filter endpoint (tries to detect event type)
app.post('/filter', async (req, res) => {
  try {
    const payload = req.body;

    // Try to detect event type from payload
    let event = eventRouter.detectEventType(payload);

    // Default to MESSAGES_UPSERT for backward compatibility
    if (!event) {
      event = 'MESSAGES_UPSERT';
    }

    await eventRouter.routeEvent(event, payload, req);

    // Auto-save every 100 messages
    const stats = statsService.getStats();
    if (stats.totals.allEvents % 100 === 0) {
      await saveConfig();
    }

    res.status(200).send('OK');
  } catch (error) {
    logger.error('Filter error', { error: error.message });
    res.status(500).send('Error');
  }
});

// Explicit account paths for the UI; legacy API paths remain primary-only.
const workspaceRoutes = require('./handlers/workspaceRoutes');
for (const workspace of workspaces) {
  app.use(`/api/accounts/${workspace.accountId}`, workspaceRoutes(workspace, baileysAccounts));
}
app.use('/api/accounts', (req, res) => res.status(404).json({ error: 'Unknown account or endpoint' }));
app.use('/api', workspaceRoutes(primaryWorkspace, baileysAccounts));

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Start server
async function startServer() {
  await baileysAccounts.load();
  await Promise.all(workspaces.map(workspace => workspace.load()));
  workspaces.forEach(workspace => workspace.start());

  if (BAILEYS_ENABLED) {
    baileysAccounts.start().catch(err => logger.error('Secondary WhatsApp startup failed', { error: err.message }));
    // Auto-connect Baileys on startup
    baileysEvents.start().catch(err => {
      logger.error('Failed to auto-start Baileys', { error: err.message });
    });

    // Connection watchdog: safety net on top of Baileys' own retry logic.
    // Forces a reconnect if the connection is down with nothing scheduled,
    // and alerts once when the connection has been down for a prolonged period.
    const PROLONGED_DISCONNECT_MS = (parseInt(process.env.PROLONGED_DISCONNECT_MINUTES) || 10) * 60 * 1000;
    let downSince = null;
    let prolongedAlertSent = false;

    setInterval(() => {
      const baileysStatus = baileysService.getStatus();
      const status = baileysStatus.status;

      if (status === 'connected') {
        downSince = null;
        prolongedAlertSent = false;
        return;
      }

      // Someone stopped the connection on purpose - don't fight them
      if (baileysStatus.manualDisconnect) {
        downSince = null;
        return;
      }

      if (downSince === null) downSince = Date.now();

      // Reconnect if nothing is scheduled (waiting_qr/connecting need no push).
      // hasPendingReconnect() also covers in-flight attempts and back-off
      // windows, so the watchdog never stacks a second socket on top.
      if ((status === 'disconnected' || status === 'error') && !baileysService.hasPendingReconnect()) {
        logger.warn('Watchdog: connection down with no reconnect scheduled, forcing reconnect');
        baileysEvents.start().catch(err => {
          logger.error('Watchdog reconnect failed', { error: err.message });
        });
      }

      if (!prolongedAlertSent && Date.now() - downSince > PROLONGED_DISCONNECT_MS) {
        prolongedAlertSent = true;
        const downMinutes = Math.round((Date.now() - downSince) / 60000);
        alertService.send({
          level: alertService.ALERT_LEVELS.CRITICAL,
          event: 'prolonged_disconnect',
          title: `WhatsApp Down for ${downMinutes}+ Minutes`,
          message: status === 'waiting_qr'
            ? 'WhatsApp is waiting for a QR scan - manual action is required to reconnect.'
            : baileysStatus.requiresRepair
              ? `WhatsApp keeps refusing this client (code ${baileysStatus.lastDisconnectCode}). The device link is most likely invalid - log out and pair again.`
              : 'The WhatsApp connection has been down for an extended period despite automatic reconnect attempts.',
          details: {
            status,
            downSince: new Date(downSince).toISOString(),
            lastDisconnectCode: baileysStatus.lastDisconnectCode,
            requiresRepair: baileysStatus.requiresRepair,
            nextAttemptAt: baileysStatus.nextAttemptAt
          }
        }).catch(() => {});
      }
    }, 60 * 1000);
  }

  app.listen(PORT, '0.0.0.0', () => {
    logger.info('WhatsApp Filter Server started', {
      version: VERSION,
      port: PORT,
      baileysEnabled: BAILEYS_ENABLED,
      contacts: config.allowedNumbers?.length || 0,
      groups: config.allowedGroups?.length || 0
    });

    console.log(`WhatsApp Filter Server v${VERSION}`);
    console.log(`Server running on port ${PORT}`);
    console.log(`Mode: ${BAILEYS_ENABLED ? 'BAILEYS (Direct WhatsApp)' : 'Evolution API (Webhook)'}`);

    if (BAILEYS_ENABLED) {
      console.log(`Baileys: Enabled - will connect automatically`);
      console.log(`QR Code: http://localhost:${PORT} (check UI for QR)`);
    } else {
      console.log(`Filter endpoint: http://localhost:${PORT}/filter`);
      console.log(`Filter with event: http://localhost:${PORT}/filter/:event`);
    }

    console.log(`Admin UI: http://localhost:${PORT}`);

    if (config.webhookUrl) {
      console.log(`Webhook target: ${config.webhookUrl}`);
    }

    console.log(`Contacts: ${config.allowedNumbers?.length || 0}`);
    console.log(`Groups: ${config.allowedGroups?.length || 0}`);

    if (process.env.ALERTS_WEBHOOK_URL) {
      console.log(`Alerts webhook: ${process.env.ALERTS_WEBHOOK_URL}`);
    }
    if (process.env.SLACK_WEBHOOK_URL) {
      console.log(`Slack alerts: Configured`);
    }
  });
}

// Crash safety: log everything, alert on fatal errors, never die silently
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', {
    error: reason?.message || String(reason),
    stack: reason?.stack
  });
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception, shutting down', { error: error.message, stack: error.stack });
  alertService.send({
    level: alertService.ALERT_LEVELS.CRITICAL,
    event: 'server_crash',
    title: 'Server Crashed',
    message: `Uncaught exception: ${error.message}. Process will exit (container should restart it).`,
    details: { error: error.message }
  }).catch(() => {}).finally(() => {
    // Give the alert a moment to go out, then exit so the container restarts clean
    setTimeout(() => process.exit(1), 2000);
  });
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('Received SIGTERM, shutting down gracefully');
  await baileysAccounts.stop();
  await Promise.all(workspaces.map(workspace => workspace.save()));
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('Received SIGINT, shutting down gracefully');
  await baileysAccounts.stop();
  await Promise.all(workspaces.map(workspace => workspace.save()));
  process.exit(0);
});

startServer().catch(error => {
  logger.error('Failed to start server', { error: error.message });
  process.exit(1);
});
