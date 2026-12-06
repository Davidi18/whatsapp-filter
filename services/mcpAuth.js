const { createHash, timingSafeEqual } = require('node:crypto');
const { z } = require('zod');

const permissions = z.array(z.enum(['read', 'send'])).min(1).max(2)
  .refine(values => new Set(values).size === values.length);
const clientSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  accounts: z.object({ primary: permissions.optional(), secondary: permissions.optional() }).strict()
    .refine(accounts => Object.keys(accounts).length > 0),
  expiresAt: z.iso.datetime({ offset: true }).optional()
}).strict();

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function parseClients(value) {
  if (!value?.trim()) return [];
  let parsed;
  try { parsed = JSON.parse(value); }
  catch { throw new Error('MCP_CLIENTS_JSON must be a JSON array of agent credentials; see docs/mcp.md'); }
  const result = z.array(clientSchema).max(32).safeParse(parsed);
  if (!result.success || new Set(result.data.map(client => client.id)).size !== result.data.length ||
      new Set(result.data.map(client => client.tokenHash)).size !== result.data.length) {
    // Never include submitted values (which might contain plaintext credentials).
    throw new Error('Invalid MCP_CLIENTS_JSON: use unique IDs/hashes and explicit primary/secondary read/send permissions; see docs/mcp.md');
  }
  return result.data;
}

function authenticate(clients, authorization, now = Date.now()) {
  const match = /^Bearer (waf_mcp_[A-Za-z0-9_-]{43})$/i.exec(authorization || '');
  if (!match) return null;
  const supplied = Buffer.from(hashToken(match[1]), 'hex');
  const client = clients.find(candidate => timingSafeEqual(supplied, Buffer.from(candidate.tokenHash, 'hex')));
  if (!client || (client.expiresAt && Date.parse(client.expiresAt) <= now)) return null;
  return client;
}

module.exports = { parseClients, authenticate, hashToken };
