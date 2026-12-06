const express = require('express');
const rateLimit = require('express-rate-limit');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { parseClients, authenticate } = require('../services/mcpAuth');
const { createMcpServer } = require('../services/mcpServer');

function mcpRoutes({ accounts, workspaces, env = process.env, logger = require('../utils/logger') }) {
  const clients = parseClients(env.MCP_CLIENTS_JSON);
  const origins = new Set();
  const configuredOrigins = clients.length ? [env.BASE_URL, ...(env.MCP_ALLOWED_ORIGINS || '').split(',')] : [];
  for (const value of configuredOrigins.filter(value => value?.trim())) {
    try {
      const url = new URL(value.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
      origins.add(url.origin);
    } catch { throw new Error('MCP origins must be valid HTTP(S) URLs (BASE_URL / MCP_ALLOWED_ORIGINS)'); }
  }
  const router = express.Router();
  const reject = (res, status, message) => res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message } });
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!clients.length) return reject(res, 503, 'MCP is disabled; configure MCP_CLIENTS_JSON');
    // Server-to-server clients omit Origin. Never trust Host to define allowed origins.
    if (req.get('Origin') && !origins.has(req.get('Origin'))) return reject(res, 403, 'Origin not allowed');
    next();
  });
  router.use(rateLimit({ windowMs: 60000, max: 120, standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => reject(res, 429, 'Too many MCP requests; retry after the Retry-After interval') }));
  router.use((req, res, next) => {
    req.mcpPrincipal = authenticate(clients, req.get('Authorization'));
    if (!req.mcpPrincipal) {
      res.set('WWW-Authenticate', 'Bearer realm="whatsapp-filter-mcp"');
      return reject(res, 401, 'Invalid or expired MCP agent token');
    }
    next();
  });
  // Authenticate before parsing and cap requests independently of webhook uploads.
  router.use(express.json({ limit: '64kb' }));
  router.post('/', async (req, res) => {
    const server = createMcpServer({ principal: req.mcpPrincipal, accounts, workspaces, logger });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // Every request has its own server and permissions; no cross-agent session state.
    res.on('close', () => { server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      logger.error('MCP request failed', { agent: req.mcpPrincipal.id });
      if (!res.headersSent) reject(res, 500, 'Unable to handle MCP request');
    }
  });
  router.all('/', (req, res) => {
    res.set('Allow', 'POST');
    reject(res, 405, 'Use Streamable HTTP POST; persistent SSE sessions are not supported');
  });
  router.use((req, res) => reject(res, 404, 'Unknown MCP endpoint'));
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    reject(res, error.type === 'entity.too.large' ? 413 : 400, 'Invalid MCP request body');
  });
  return router;
}

module.exports = mcpRoutes;
