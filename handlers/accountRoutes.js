const express = require('express');
const { normalizePhone, normalizeGroupId } = require('../utils/validators');

// Compare just the identifiers. Names, types and destinations are independent
// even when both accounts intentionally allow the same people or groups.
function sameMembers(left, right, key) {
  if (!left?.length || !right?.length) return false;
  const a = new Set(left.map(key));
  const b = new Set(right.map(key));
  return !a.has('') && a.size === b.size && [...a].every(value => b.has(value));
}

// Mounted behind the existing /api authentication middleware.
function accountRoutes(accounts, workspaces = []) {
  const router = express.Router();
  const [first, second] = workspaces.map(workspace => workspace.config);
  const handle = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (error) {
      if (error.retryAfterSeconds) res.set('Retry-After', String(error.retryAfterSeconds));
      res.status(error.status || 500).json({ error: error.message, code: error.code, retryAfterSeconds: error.retryAfterSeconds });
    }
  };
  router.get('/', handle(async (req, res) => res.json({
    accounts: accounts.list().map(account => {
      const workspace = workspaces.find(item => item.accountId === account.id);
      return { ...account, routingRevision: workspace?.routing.describe().revision };
    }),
    matchingAllowlists: {
      contacts: sameMembers(first?.allowedNumbers, second?.allowedNumbers, item => normalizePhone(String(item?.phone || ''))),
      groups: sameMembers(first?.allowedGroups, second?.allowedGroups, item => normalizeGroupId(String(item?.groupId || '')))
    }
  })));
  router.get('/:id/status', handle(async (req, res) => res.json(accounts.status(req.params.id))));
  router.get('/:id/qrcode', handle(async (req, res) => res.json(accounts.service(req.params.id).getQRCode())));
  router.patch('/:id/settings', handle(async (req, res) => {
    res.json(await accounts.setSending(req.params.id, req.body.sendingEnabled));
  }));
  router.post('/:id/connect', handle(async (req, res) => {
    const success = await accounts.connect(req.params.id);
    res.status(success ? 200 : 503).json({ success, ...(success ? {} : { error: 'Connection attempt failed; check account status' }) });
  }));
  router.post('/:id/disconnect', handle(async (req, res) => {
    await accounts.disconnect(req.params.id);
    res.json({ success: true });
  }));
  router.post('/:id/logout', handle(async (req, res) => {
    await accounts.disconnect(req.params.id, true);
    res.json({ success: true });
  }));
  router.post('/:id/pairing-code', handle(async (req, res) => {
    const account = accounts.service(req.params.id);
    if (typeof req.body.phone !== 'string' || !/^\d{7,15}$/.test(req.body.phone)) {
      return res.status(400).json({ error: 'phone must be 7–15 digits including country code' });
    }
    const code = await account.requestPairingCode(req.body.phone);
    res.json({ success: true, code });
  }));
  router.post('/:id/send', handle(async (req, res) => {
    const result = await accounts.send(req.params.id, req.body.to, req.body.message, req.get('Idempotency-Key'));
    res.json({ success: true, accountId: req.params.id, messageId: result.key.id, replayed: result.replayed });
  }));
  return router;
}

module.exports = accountRoutes;
