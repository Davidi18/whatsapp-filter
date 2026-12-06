#!/usr/bin/env node
const { randomBytes } = require('node:crypto');
const { parseArgs } = require('node:util');
const { hashToken, parseClients } = require('../services/mcpAuth');

function generateKey(args) {
  const { values } = parseArgs({ args, options: {
    name: { type: 'string' }, read: { type: 'string', multiple: true }, send: { type: 'string', multiple: true },
    expires: { type: 'string' }, help: { type: 'boolean' }
  } });
  if (values.help) return 'Usage: npm run mcp:key -- --name openclaw --read secondary [--send secondary] [--expires 2027-01-01T00:00:00Z]\nRepeat --read / --send to grant another account. No permission is granted by default.';
  const accounts = Object.create(null);
  for (const permission of ['read', 'send']) {
    for (const id of values[permission] || []) {
      if (!['primary', 'secondary'].includes(id)) throw new Error('Account must be primary or secondary');
      accounts[id] ||= [];
      if (!accounts[id].includes(permission)) accounts[id].push(permission);
    }
  }
  const token = 'waf_mcp_' + randomBytes(32).toString('base64url');
  const client = { id: values.name, tokenHash: hashToken(token), accounts,
    ...(values.expires ? { expiresAt: values.expires } : {}) };
  parseClients(JSON.stringify([client]));
  if (values.expires && Date.parse(values.expires) <= Date.now()) throw new Error('Expiration must be in the future');
  return JSON.stringify({ token, client }, null, 2);
}

if (require.main === module) {
  try { process.stdout.write(generateKey(process.argv.slice(2)) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
module.exports = { generateKey };
