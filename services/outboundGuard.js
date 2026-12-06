const fs = require('fs').promises;
const path = require('path');
const { createHash, randomUUID } = require('crypto');

const RETENTION_MS = 24 * 60 * 60 * 1000;
function failure(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

// Single-process durable send journal. Persist intent before contacting WhatsApp;
// ambiguous outcomes are never automatically retried. No message text is stored.
function createOutboundGuard({ filePath, minIntervalMs = 10000, now = Date.now }) {
  if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0) throw new Error('OUTBOUND_MIN_INTERVAL_MS must be a non-negative integer');
  let records = {};
  let writes = Promise.resolve();
  const inFlight = new Map();
  async function load() {
    try {
      const saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid outbound journal');
      for (const row of Object.values(saved)) {
        if (!['primary', 'secondary'].includes(row?.accountId) || !['pending', 'sent', 'unknown'].includes(row.state) ||
            typeof row.digest !== 'string' || !Number.isFinite(row.createdAt) || (row.state === 'sent' && typeof row.messageId !== 'string')) {
          throw new Error('Invalid outbound journal entry');
        }
      }
      records = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  function change(fn) {
    const operation = writes.then(async () => {
      const next = structuredClone(records);
      const result = fn(next);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath + '.tmp', JSON.stringify(next), { mode: 0o600 });
      await fs.rename(filePath + '.tmp', filePath);
      records = next;
      return result;
    });
    writes = operation.catch(() => {});
    return operation;
  }
  function replay(row, digest) {
    if (row.digest !== digest) throw failure(409, 'REQUEST_ID_CONFLICT', 'This request ID was already used for different message content');
    if (row.state !== 'sent') throw failure(409, 'SEND_UNCERTAIN', 'Previous send outcome is unknown. Check WhatsApp before starting a new send');
    return { key: { id: row.messageId }, replayed: true };
  }
  function run({ accountId, requestId = randomUUID(), to, message }, validate, send) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) {
      return Promise.reject(failure(400, 'INVALID_REQUEST_ID', 'Idempotency-Key must contain 8–128 letters, digits, hyphens or underscores'));
    }
    const key = `${accountId}:${requestId}`;
    const digest = createHash('sha256').update(JSON.stringify([to, message])).digest('hex');
    if (inFlight.has(key)) {
      const existing = inFlight.get(key);
      return existing.digest === digest ? existing.promise : Promise.reject(failure(409, 'REQUEST_ID_CONFLICT', 'Request ID is in use for different message content'));
    }
    const promise = execute().finally(() => inFlight.delete(key));
    inFlight.set(key, { digest, promise });
    return promise;

    async function execute() {
      const cached = await change(next => {
        for (const [id, row] of Object.entries(next)) {
          if (now() - row.createdAt >= RETENTION_MS && (id === key || !inFlight.has(id))) delete next[id];
        }
        if (next[key]) return replay(next[key], digest);
        const own = Object.entries(next).filter(([, row]) => row.accountId === accountId);
        if (own.some(([id, row]) => row.state === 'pending' && inFlight.has(id))) {
          throw failure(409, 'SEND_IN_PROGRESS', 'A message is already being sent from this number');
        }
        const lastAttempt = own.reduce((latest, [, row]) => Math.max(latest, row.createdAt), -Infinity);
        const remaining = lastAttempt + minIntervalMs - now();
        if (remaining > 0) throw failure(429, 'SEND_COOLDOWN', 'Please wait before sending another message from this number', { retryAfterSeconds: Math.ceil(remaining / 1000) });
        if (own.length >= 1000) throw failure(429, 'JOURNAL_FULL', 'Send history capacity reached; wait for older entries to expire');
        next[key] = { accountId, digest, createdAt: now(), state: 'pending' };
        return null;
      });
      if (cached) return cached;
      // Recheck permission after disk I/O, immediately before handing off.
      try { validate(); }
      catch (error) {
        await change(next => { delete next[key]; });
        throw error;
      }
      let result;
      try { result = await send(); }
      catch {
        await change(next => { next[key].state = 'unknown'; });
        throw failure(502, 'SEND_UNCERTAIN', 'WhatsApp did not confirm sending. Check WhatsApp before starting a new send');
      }
      if (typeof result?.key?.id !== 'string') {
        throw failure(502, 'SEND_UNCERTAIN', 'WhatsApp returned no message ID. Check WhatsApp before starting a new send');
      }
      await change(next => { next[key].state = 'sent'; next[key].messageId = result.key.id; });
      return { key: { id: result.key.id }, replayed: false };
    }
  }
  async function drain() {
    await Promise.allSettled([...inFlight.values()].map(item => item.promise));
    await writes;
  }
  return { load, run, drain, minIntervalMs };
}

module.exports = { createOutboundGuard };
