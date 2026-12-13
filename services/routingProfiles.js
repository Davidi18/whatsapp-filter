const { randomUUID } = require('node:crypto');

// The connection slot owns its archives and environment. Within the slot, each
// linked phone owns a separate allowlist and UI-defined forwarding settings.
function createRoutingProfiles({ config, env, validators, webhookService, persist }) {
  let phone = null;
  let inactive = {};
  let previous = null;
  let revision = randomUUID();
  let pending = null;

  function snapshot(source) {
    return {
      allowedNumbers: source.allowedNumbers || [],
      allowedGroups: source.allowedGroups || [],
      customContactTypes: source.customContactTypes || [],
      customGroupTypes: source.customGroupTypes || [],
      typeWebhooks: source.typeWebhooks || {},
      ...(!env.WEBHOOK_URL && source.webhookUrl ? { webhookUrl: source.webhookUrl } : {})
    };
  }

  function apply(profile) {
    Object.assign(config, snapshot(profile), { webhookUrl: env.WEBHOOK_URL || profile.webhookUrl || '' });
    validators.setCustomTypes(config.customContactTypes, config.customGroupTypes);
    webhookService.init(config.webhookUrl);
    webhookService.setTypeWebhooks(config.typeWebhooks);
  }

  function load(saved) {
    const state = saved.routingProfiles;
    if (state) {
      if (state.phone !== null && !/^\d{7,15}$/.test(state.phone)) throw new Error('Invalid routing owner');
      phone = state.phone;
      inactive = state.inactive || {};
      previous = state.previous || null;
    }
    apply(saved);
  }

  function currentProfile() {
    return pending || { ...snapshot(config), previous };
  }

  function serialize() {
    const { previous: backup, ...active } = currentProfile();
    return { ...active, routingProfiles: { phone, inactive, previous: backup } };
  }

  function describe() {
    return { phone, revision, hasPrevious: !!previous };
  }

  // Called synchronously by the connection callback before any new messages
  // are filtered. Older files have no owner, so retain their list on first link.
  function bind(raw) {
    const number = String(raw || '').split(/[:@]/)[0].replace(/^\+/, '');
    if (!/^\d{7,15}$/.test(number)) throw new Error('Unknown WhatsApp phone');
    if (phone === number) return;
    if (phone) {
      inactive[phone] = currentProfile();
      pending = null;
      const returning = inactive[number] || {};
      delete inactive[number];
      previous = returning.previous || null;
      apply(returning);
    }
    phone = number;
    revision = randomUUID();
    return persist();
  }

  // Swapping rather than deleting keeps the previous list recoverable, even
  // after a restart. Never take a snapshot of another account's data.
  async function change(action, expectedRevision) {
    if (pending || expectedRevision !== revision) {
      throw Object.assign(new Error('This list changed. Refresh the number and try again.'), { status: 409 });
    }
    if (action !== 'separate' && action !== 'restore') {
      throw Object.assign(new Error('Unknown list action'), { status: 400 });
    }
    if ((action === 'restore') !== !!previous) {
      throw Object.assign(new Error('This list action is no longer available.'), { status: 409 });
    }
    // Leave the live filter and webhook unchanged until the write succeeds.
    const next = { ...snapshot(previous || {}), previous: snapshot(config) };
    pending = next;
    try {
      await persist();
      // A different phone may already own this slot. In that case bind()
      // archived the pending profile under its original owner.
      if (pending !== next) return;
      apply(next);
      previous = next.previous;
      revision = randomUUID();
    } finally {
      if (pending === next) pending = null;
    }
  }

  return { load, serialize, describe, bind, change, isChanging: () => !!pending };
}

module.exports = { createRoutingProfiles };
