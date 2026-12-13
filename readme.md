# 🔥 WhatsApp Filter System

> **Smart WhatsApp message filtering with retro terminal UI**

A powerful Node.js application that filters WhatsApp messages from Evolution API and forwards only authorized contacts to your n8n workflows or other webhooks.

![Terminal Style](https://img.shields.io/badge/Style-Retro%20Terminal-00ff9f)
![Node.js](https://img.shields.io/badge/Node.js-18+-green)
![Docker](https://img.shields.io/badge/Docker-Ready-blue)
![License](https://img.shields.io/badge/License-MIT-yellow)

## ✨ Features

- 🛡️ **Smart Filtering**: Only authorized contacts and groups get through
- 🎨 **Retro Terminal UI**: Beautiful 80s-style admin interface
- 🔐 **Secure**: Basic Auth + IP whitelisting support
- 📊 **Real-time Stats**: Monitor filtered vs allowed messages
- 🔄 **Auto-persist**: Contacts survive deployments
- 🚀 **Fast**: Sub-5ms filtering decisions
- 📱 **Responsive**: Works perfectly on mobile
- 🔗 **RESTful API**: Full programmatic control
- 🤖 **Agent MCP**: Remote Streamable HTTP tools for OpenClaw/Hermes, with separate agent keys and per-number read/send permissions ([setup](docs/mcp.md))
- 📚 **Self-documenting**: Built-in API docs
- 🤖 **Mention Detection**: Auto-detect @mentions & keywords → forward to OpenClaw for AI responses ([docs](MENTION_DETECTION.md))
- 👥 **Group Support**: Filter and route group messages with type-based webhooks
- 🔀 **Smart Routing**: Route different contact/group types to different webhooks
- 🔍 **Coverage Analysis**: See which types are missing webhook configurations
- ⚡ **Auto-retry**: 3 retries with exponential backoff for webhook failures
- 🔄 **Dual Mode**: Works with Evolution API (webhook) or Baileys (direct WhatsApp connection)

## 🎯 How It Works

```
WhatsApp → Evolution API/Baileys → Filter System → n8n/Webhooks
                                         ↓
                                 Check Authorized
                                  Contacts/Groups
                                         ↓
                                 Route by Type
                                         ↓
                            ┌────────────┴────────────┐
                            ↓                         ↓
                      Default Webhook         Type-Specific Webhooks
                      (e.g., n8n)             (VIP, BUSINESS, etc.)
```

### Message Flow

1. **WhatsApp** → Message arrives (personal or group)
2. **Evolution API/Baileys** → Sends to filter system
3. **Filter checks**:
   - Is sender/group in allowed list?
   - What's the entity type? (VIP, BUSINESS, GENERAL, etc.)
   - Is there a webhook configured for this type?
4. **Smart routing**:
   - Type-specific webhook → Use it
   - No type webhook → Use default webhook
   - No webhook at all → Log with `reason: 'no_webhook_for_type'`
5. **Auto-retry**: Failed webhooks retry 3 times with exponential backoff
6. **Stats tracking**: All actions logged for monitoring

## 🚀 Quick Start

### Prerequisites

- Node.js 18+
- Evolution API instance
- n8n or webhook endpoint
- (Optional) Coolify for deployment

### 1. Clone & Install

```bash
git clone <your-repo>
cd whatsapp-filter
npm install
```

### 2. Configure Environment

```bash
# Required
WEBHOOK_URL=https://your-n8n.com/webhook/evolution
ADMIN_USERNAME=admin
ADMIN_PASSWORD=your-secure-password

# Optional
PORT=3000
NODE_ENV=production
ALLOWED_IPS=192.168.1.0/24,10.0.0.0/8
```

### 3. Run Locally

```bash
npm start
```

### 4. Configure Evolution API

Set your Evolution API webhook to:
```
https://your-domain.com/filter
```

### 5. Access Admin Interface

Visit: `https://your-domain.com`
- Username: `admin`
- Password: `your-secure-password`

## 🐳 Docker Deployment

### Basic Docker

```dockerfile
FROM node:18-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .
RUN mkdir -p config
EXPOSE 3000
CMD ["npm", "start"]
```

```bash
docker build -t whatsapp-filter .
docker run -d \
  -p 3000:3000 \
  -e WEBHOOK_URL=https://your-n8n.com/webhook \
  -e ADMIN_USERNAME=admin \
  -e ADMIN_PASSWORD=secure123 \
  -v ./data:/app/config \
  whatsapp-filter
```

### Coolify Deployment

1. **Create Application**: Docker → Repository
2. **Environment Variables**:
   ```
   WEBHOOK_URL=https://your-n8n.com/webhook
   ADMIN_USERNAME=admin
   ADMIN_PASSWORD=secure123
   PORT=3000
   ```
3. **Add Storage**: `/app/config` → Volume Mount
4. **Deploy**

## 🎮 Admin Interface

Beautiful retro terminal-style interface with:

- 📊 **Real-time dashboard** with system stats
- ➕ **Add contacts** with phone, name, and type
- 🗑️ **Remove contacts** with one click
- 📱 **Mobile responsive** design
- ⚡ **Live updates** every 30 seconds

### Contact & Group Types

#### Contact Types
- **PERSONAL**: Friends, family
- **BUSINESS**: Clients, partners
- **VIP**: Priority contacts (can route to separate webhook)
- **TEMP**: Temporary access

#### Group Types
- **GENERAL**: Regular groups
- **BUSINESS**: Business/work groups
- **VIP**: Priority groups
- **SUPPORT**: Customer support groups
- **TEAM**: Internal team chats

Each type can have its own webhook URL for smart routing!

## 🔧 API Reference

### Health Check
```bash
GET /health
# No auth required
```

### API Documentation
```bash
GET /docs
# Complete interactive API docs
```

### Contacts Management

#### Get All Contacts
```bash
curl -X GET https://your-domain.com/api/config \
  -u "admin:password"
```

#### Add Contact
```bash
curl -X POST https://your-domain.com/api/contacts/add \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{
    "phone": "972501234567",
    "name": "John Doe",
    "type": "BUSINESS"
  }'
```

#### Update Contact
```bash
curl -X PUT https://your-domain.com/api/contacts/972501234567 \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{"type": "VIP"}'
```

#### Delete Contact
```bash
curl -X DELETE https://your-domain.com/api/contacts/972501234567 \
  -u "admin:password"
```

### Groups Management

#### Get All Groups (with webhook status)
```bash
curl -X GET https://your-domain.com/api/groups \
  -u "admin:password"
```

Response includes webhook configuration status:
```json
{
  "groups": [
    {
      "groupId": "120363123456789012@g.us",
      "name": "Family Group",
      "type": "GENERAL",
      "webhookConfigured": true,
      "webhookUrl": "https://n8n.example.com/webhook/default"
    }
  ]
}
```

#### Add Group
```bash
curl -X POST https://your-domain.com/api/groups/add \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{
    "groupId": "120363123456789012@g.us",
    "name": "Team Chat",
    "type": "TEAM"
  }'
```

#### Update Group
```bash
curl -X PUT https://your-domain.com/api/groups/120363123456789012@g.us \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{"type": "VIP"}'
```

#### Delete Group
```bash
curl -X DELETE https://your-domain.com/api/groups/120363123456789012@g.us \
  -u "admin:password"
```

### Webhook Configuration

#### Set Default Webhook
```bash
curl -X POST https://your-domain.com/api/webhook \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{
    "webhookUrl": "https://n8n.example.com/webhook/default"
  }'
```

#### Set Type-Specific Webhooks
```bash
curl -X POST https://your-domain.com/api/webhooks/types \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{
    "typeWebhooks": {
      "VIP": "https://n8n.example.com/webhook/vip",
      "BUSINESS": "https://n8n.example.com/webhook/business",
      "TEAM": "https://n8n.example.com/webhook/team"
    }
  }'
```

#### Get Webhook Coverage Analysis
```bash
curl -X GET https://your-domain.com/api/webhooks/types \
  -u "admin:password"
```

Response shows which types lack webhooks:
```json
{
  "typeWebhooks": {
    "VIP": "https://n8n.example.com/webhook/vip"
  },
  "defaultWebhook": "https://n8n.example.com/webhook/default",
  "coverage": {
    "groups": [
      {
        "type": "GENERAL",
        "hasWebhook": true,
        "count": 3
      },
      {
        "type": "TEAM",
        "hasWebhook": false,
        "count": 2
      }
    ],
    "missingWebhooks": {
      "groups": ["TEAM"],
      "contacts": []
    }
  }
}
```

## 🔀 Type-Based Routing

One of the most powerful features - route different message types to different webhooks!

### Use Cases

1. **VIP Priority Queue**
   - VIP contacts → Urgent n8n workflow
   - Regular contacts → Standard workflow

2. **Business Separation**
   - BUSINESS contacts → CRM integration
   - PERSONAL contacts → Personal automation

3. **Group Categorization**
   - TEAM groups → Slack notifications
   - SUPPORT groups → Ticketing system
   - GENERAL groups → Archive workflow

### How It Works

```javascript
// Incoming message from VIP contact
{
  "entityType": "VIP",
  "sourceType": "personal",
  "message": "Urgent request"
}
// → Routes to: https://n8n.example.com/webhook/vip

// Incoming message from GENERAL group
{
  "entityType": "GENERAL",
  "sourceType": "group",
  "message": "Regular discussion"
}
// → Routes to: https://n8n.example.com/webhook/default

// Message with no webhook configured
{
  "entityType": "TEMP",
  "sourceType": "personal"
}
// → Logged with reason: 'no_webhook_for_type'
```

### Configuration Example

```bash
# Set default webhook for all unconfigured types
export WEBHOOK_URL=https://n8n.example.com/webhook/default

# Configure type-specific webhooks via API
curl -X POST https://your-domain.com/api/webhooks/types \
  -u "admin:password" \
  -H "Content-Type: application/json" \
  -d '{
    "typeWebhooks": {
      "VIP": "https://n8n.example.com/webhook/vip",
      "BUSINESS": "https://n8n.example.com/webhook/business",
      "TEAM": "https://n8n.example.com/webhook/team",
      "SUPPORT": "https://support.example.com/api/ticket"
    }
  }'
```

### Monitoring Coverage

Check which types need webhooks:

```bash
curl https://your-domain.com/api/webhooks/types -u "admin:password"
```

Look for `missingWebhooks` in the response to identify gaps.

## 📊 System Architecture

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│   WhatsApp      │ -> │  Evolution API  │ -> │  Filter System  │
└─────────────────┘    └─────────────────┘    └─────────────────┘
                                                        │
                                               ┌─────────────────┐
                                               │   Admin UI      │
                                               │   - Add/Remove  │
                                               │   - Statistics  │
                                               │   - Monitoring  │
                                               └─────────────────┘
                                                        │
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│   Your n8n      │ <- │   Webhook       │ <- │  Allowed Only   │
│   Workflows     │    │   Forward       │    │   Messages      │
└─────────────────┘    └─────────────────┘    └─────────────────┘
```

## 🛡️ Security Features

- **Basic Authentication**: Username/password for admin access
- **IP Whitelisting**: Restrict access by IP ranges
- **Input Validation**: Sanitized inputs prevent XSS
- **Rate Limiting**: 100 requests/minute protection
- **Secure Headers**: Helmet.js security middleware
- **Environment Secrets**: Sensitive data in env vars

## 📈 Performance

- **< 5ms**: Average filtering response time
- **Memory Efficient**: ~50MB RAM usage
- **Auto-scaling**: Handles 1000+ messages/hour
- **Persistent Storage**: Volume-backed contact storage
- **Graceful Degradation**: Continues working if n8n is down

## 🔧 Configuration

### Environment Variables

| Variable | Required | Description | Default |
|----------|----------|-------------|---------|
| `WEBHOOK_URL` | ⚠️ | Default webhook URL (or set in UI) | - |
| `SECONDARY_WEBHOOK_URL` | ❌ | Secondary webhook (non-blocking) | - |
| `ADMIN_USERNAME` | ✅ | Admin interface username | - |
| `ADMIN_PASSWORD` | ✅ | Admin interface password | - |
| `PORT` | ❌ | Server port | `3000` |
| `NODE_ENV` | ❌ | Environment | `production` |
| `ALLOWED_IPS` | ❌ | IP whitelist (comma-separated) | All IPs |
| `ENABLE_MENTION_DETECTION` | ❌ | Enable @mention detection | `false` |
| `MENTION_WEBHOOK_URL` | ❌ | OpenClaw webhook for mentions | - |
| `MENTION_API_KEY` | ❌ | API key for mention webhook | - |
| `MENTION_KEYWORDS` | ❌ | Comma-separated keywords | `דוד,david` |
| `MENTION_ONLY_OPENCLAW` | ❌ | Only forward mentions to OpenClaw | `false` |
| `ENABLE_MESSAGE_UPDATES` | ❌ | Forward read/delivered status | `false` |
| `BAILEYS_ENABLED` | ❌ | Use Baileys (direct WhatsApp) | `false` |
| `BAILEYS_WA_VERSION` | ❌ | Pin the WhatsApp Web protocol version, e.g. `2.3000.1043857760` | looked up at runtime |
| `BAILEYS_SLOW_RETRY_MS` | ❌ | Retry interval after fast retries are exhausted | `300000` (5 min) |
| `BAILEYS_REJECT_BACKOFF_MS` | ❌ | First back-off when WhatsApp refuses the connection (405/403); doubles each time | `300000` (5 min) |
| `BAILEYS_REJECT_BACKOFF_MAX_MS` | ❌ | Cap for that back-off | `3600000` (60 min) |
| `BAILEYS_REJECTS_BEFORE_REPAIR` | ❌ | Consecutive refusals before the "re-pair needed" alert | `3` |
| `PROLONGED_DISCONNECT_MINUTES` | ❌ | Minutes offline before the critical alert | `10` |

### Connection Recovery

Baileys reconnects itself: fast backoff (1s→16s, 5 attempts), then a slow retry
every `BAILEYS_SLOW_RETRY_MS`. A watchdog forces an attempt if nothing is
scheduled, and only then - it never stacks a second socket on top of a pending
attempt.

#### Status code 405

**405 almost always means the WhatsApp Web protocol version is too old.**
WhatsApp answers 405 on the WebSocket upgrade - before any QR, before any auth -
so every attempt fails identically no matter what the session looks like.

The version is resolved on each connect, in this order:

1. `BAILEYS_WA_VERSION`, if set
2. `web.whatsapp.com` (the source of truth), cached 6h on success
3. the version file published on the Baileys repo
4. the version compiled into the installed `@whiskeysockets/baileys` - a last
   resort that goes stale as the package ages, and is never cached

Baileys swallows lookup failures silently, so `Baileys connecting` logs
`versionSource` and `versionIsStale`, and a fallback logs an explicit error.
If `versionSource` is `bundled-fallback`, the container cannot reach
`web.whatsapp.com` or `raw.githubusercontent.com`: open that egress, upgrade the
package, or pin `BAILEYS_WA_VERSION`. A 405 also drops the cached version so the
next attempt re-resolves it instead of retrying the same rejected one.

Other causes of 405, once the version is confirmed current: the device link is no
longer valid (log out and pair again), or WhatsApp is rate-limiting this server
IP. Retrying fast cannot fix either and keeps the block alive, so those closes
get an escalating back-off (5 → 10 → 20 → … → 60 min).
After `BAILEYS_REJECTS_BEFORE_REPAIR` refusals in a row, `requiresRepair` is
exposed on `/api/baileys/status` and `/health/connection`, and a critical alert
is sent: log out in the UI and pair the device again.

`POST /api/baileys/disconnect` only closes the socket and keeps the paired
session (reconnect needs no QR). Only `POST /api/baileys/logout` unlinks the
device. Shutting the container down (SIGTERM) never logs out.

### Phone Number Format

- **Supported**: `972-XX-XXX-XXXX` or `972XXXXXXXXX`
- **Validation**: Israeli mobile numbers only
- **Storage**: Cleaned format without dashes

## 📝 Logs & Monitoring

### Log Levels
```bash
# System events
🚀 Server startup
✅ Configuration loaded
📞 Message processing
🚫 Filtered messages
❌ Error conditions
```

### Health Monitoring
```bash
curl https://your-domain.com/health
```

Returns:
- System uptime
- Memory usage  
- Contact count
- Webhook status
- Version info

## 🧪 Testing

### Test Filter Endpoint
```bash
curl -X POST https://your-domain.com/filter \
  -H "Content-Type: application/json" \
  -d '{
    "key": {
      "remoteJid": "972501234567@s.whatsapp.net"
    },
    "message": {
      "conversation": "test message"
    }
  }'
```

### Test Webhook Connection
```bash
curl -X POST https://your-domain.com/api/test-webhook \
  -u "admin:password"
```

## 🚨 Troubleshooting

### Common Issues

#### Filter Not Receiving Messages
1. Check Evolution API webhook URL
2. Verify Evolution is sending POST requests
3. Check network connectivity
4. If using Baileys mode, check QR code connection

#### Messages Not Forwarding
1. **Check webhook coverage**: `GET /api/webhooks/types` to see missing webhooks
2. **Group messages not forwarding**: Verify group type has webhook configured
3. Test webhook endpoint directly
4. Check WEBHOOK_URL environment variable
5. Verify n8n webhook accepts POST
6. Check logs for `reason: 'no_webhook_for_type'`

#### Messages Not Being Sent (allowed_no_webhook status)
**Critical Fix** - commits `33416f5` and `b0e4fe8`:

If you see `action: 'allowed_no_webhook'` in logs, your messages are **not being forwarded**!

**Cause:**
- No default webhook configured (`WEBHOOK_URL` env var not set)
- AND no type-specific webhook for this contact/group type

**Solution:**
1. **Set default webhook**: `export WEBHOOK_URL=https://n8n.example.com/webhook`
2. **OR configure type-specific webhooks** via API or UI
3. **Check coverage**: `GET /api/webhooks/types` to see what's missing

**How to identify:**
```bash
# Check logs for this warning
grep "allowed_no_webhook" logs/

# Check webhook coverage
curl https://your-domain.com/api/webhooks/types -u "admin:password" | jq '.coverage.missingWebhooks'
```

**Expected behavior:**
- ✅ `action: 'forwarded'` = Message was actually sent to webhook
- ⚠️ `action: 'allowed_no_webhook'` = Message passed filter but not sent (FIX THIS!)
- ❌ `action: 'filtered'` = Message blocked by filter (normal)
- ❌ `action: 'failed'` = Webhook request failed (check webhook endpoint)

#### Admin Interface Not Loading
1. Check ADMIN_USERNAME/PASSWORD
2. Verify Basic Auth headers
3. Check browser network tab

### Debug Mode
```bash
# Enable verbose logging
NODE_ENV=development npm start
```

### Check Logs
```bash
# Docker
docker logs container-name

# PM2
pm2 logs whatsapp-filter

# Direct
tail -f /var/log/whatsapp-filter.log
```

## 🤝 Contributing

1. Fork the repository
2. Create feature branch: `git checkout -b feature/amazing-feature`
3. Commit changes: `git commit -m 'Add amazing feature'`
4. Push to branch: `git push origin feature/amazing-feature`
5. Open Pull Request

## 📝 Recent Updates

### v2.1.1 (2026-02-23) - CRITICAL FIX
**🔴 Critical Fix: Prevent Silent Message Loss**
- **BREAKING SEMANTIC CHANGE**: Messages are NEVER marked "forwarded" without webhook
- New status: `allowed_no_webhook` for messages that pass filter but have no webhook
- Clear WARNING logs when webhook is missing (not silent failure)
- Prevents data loss from misconfigured or missing webhook URLs

**Message Status Semantics:**
- `forwarded` ✅ = Actually sent to webhook
- `allowed_no_webhook` ⚠️ = Passed filter, but no webhook configured
- `filtered` ❌ = Blocked by filter
- `failed` ❌ = Webhook request failed

### v2.1.0 (2026-02-23)
**🐛 Critical Fix: Group Message Forwarding**
- Fixed bug where group messages were marked "forwarded" but not actually sent
- Added entity-type-specific webhook validation before forwarding
- Improved logging with `reason: 'no_webhook_configured'` for better debugging

**✨ New Features**
- Webhook coverage analysis API endpoint
- Group webhook status in GET `/api/groups`
- Per-type webhook routing for contacts and groups
- Missing webhook detection and reporting

**🔧 Improvements**
- Better error messages for webhook failures
- Enhanced API responses with webhook configuration status
- Improved debugging with entityType in all log events

### v2.0.0
- Added Baileys support (direct WhatsApp connection)
- Mention detection system with OpenClaw integration
- Group message support
- Type-based webhook routing
- Auto-retry with exponential backoff
- Secondary webhook support

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- [Evolution API](https://github.com/EvolutionAPI/evolution-api) - WhatsApp API
- [n8n](https://n8n.io) - Workflow automation
- [Express.js](https://expressjs.com) - Web framework
- [Coolify](https://coolify.io) - Deployment platform

## 📞 Support

- 📧 **Email**: info@ystrudel.marketing
- 💬 **Issues**: [GitHub Issues](https://github.com/yourusername/whatsapp-filter/issues)
- 📖 **Docs**: Built-in at `/docs`

---

**Made with ❤️ and terminal nostalgia**

> *"Because not every WhatsApp message deserves your attention"*

## Two independent WhatsApp workspaces

The original green terminal design is retained. Choose **Primary number** or **Second number** at the top; the active number and its phone number stay visible above four tools shared by both accounts:

- **Messages**: saved conversations, including incoming/outgoing direction and attachments. The expandable **Activity & delivery log** contains recent filtered/forwarded events and statistics.
- **Contacts & groups**: a separate allowlist, custom types, and WhatsApp group import for the selected number.
- **Send message**: one recipient and a draft belonging only to this number. The confirmation identifies the sending number. Drafts/results survive switching numbers, but drafts clear on reload or logout.
- **Settings**: this number's connection/QR/pairing controls, sending switch, webhook routing, alerts and configuration backup/restore.

With `BAILEYS_ENABLED=true`, both numbers receive, filter and save messages using their own allowlists. The second number starts with an empty allowlist: add its contacts/groups to begin saving their messages. **Sending paused does not pause receiving or saving.** Incoming messages are saved before webhook forwarding, and a webhook is optional. Existing saved conversations remain available when a number is disconnected. This update does not import earlier Green API history or fetch a complete WhatsApp archive.

The sending switch starts **off** for the second number and preserves the existing primary setting. There is no bulk send or automatic fallback to another sender. Account switching is locked while sending or saving settings. Sending is also blocked if connection status is unavailable or over 20 seconds old.

Switching numbers in **Contacts & groups** or **Settings** keeps that panel open. The dashboard clears the previous data immediately and verifies the selected account before showing the new lists or enabling changes. The number appears beside each list and above the forwarding settings. Click the contact/group counts there to review the selected allowlist. If both accounts have the same nonempty set of contact numbers or group IDs, the dashboard says so. Each account still has its own names, types and webhook destinations. Personal and business contact types can be used on either number.

### If a number shows the wrong forwarding list

**Contacts & groups** shows the saved forwarding allowlist. It does not sync the phone's address book. **Import from WhatsApp** lists groups available to the selected connection.

Starting with v2.4.2, each slot remembers separate contacts, groups, custom types and dashboard-configured forwarding webhooks for each phone linked to it. Pairing a different phone starts a new list. Pairing a returning phone in the same slot brings back its own list. Older files have no owner, so the first connection after upgrading keeps the existing configuration.

1. Check the phone number above the list. If the other account needs a copy, use **Settings → Backup & Restore → Export config**, then import the file in that account and verify its destinations. Exports include the active list, custom types and type webhooks. The default webhook must be set separately.
2. Select the number that needs an empty list. In **Contacts & groups**, choose **Start separate list** and confirm the phone number. This saves the previous list and its dashboard-configured forwarding webhooks for recovery.
3. Add the intended contacts and groups, then set the forwarding webhook in **Settings**. **Restore previous list** swaps the two lists and their saved forwarding settings, even after a restart.

Both actions leave the other account, message archives, alerts and environment settings unchanged. Check any locked `WEBHOOK_URL`, `SECONDARY_WEBHOOK_URL` or `SECONDARY_ACCOUNT_WEBHOOK_URL` before adding entries. Those settings belong to the slot.

The dashboard sends `X-WhatsApp-Account` and, once loaded, `X-Routing-Revision` on workspace requests. A mismatched account or outdated list revision returns HTTP 409. The response headers and `/config` fields `accountId` and `routing` identify the serving account and active list. Existing API clients may omit the request headers. Preserve both response headers through any reverse proxy.

**Disconnect** keeps the selected session. **Unlink** removes only that session and requires pairing again. Unlinking does not delete its saved messages or settings. Existing linked numbers do not need to be paired again for this update.

Keep the entire `config/` volume persistent:

| Data | Primary number | Second number |
| --- | --- | --- |
| WhatsApp session | `config/baileys_auth/` (unchanged) | `config/baileys_auth_secondary/` (unchanged) |
| LID mappings | `config/lid-map.json` | `config/lid-map-secondary.json` |
| Contacts, routing, alerts | `config/contacts.json` | `config/accounts/secondary/contacts.json` |
| Saved conversations | `config/messages.json` | `config/accounts/secondary/messages.json` |
| Events and counters | `config/stats.json` | `config/accounts/secondary/stats.json` |
| Attachments and index | `config/media/`, `config/media_index.json` | `config/accounts/secondary/media/`, `config/accounts/secondary/media_index.json` |

`config/baileys-accounts.json` still holds the independent send permissions and secondary auto-connect setting. Legacy primary files stay in place; no history is copied between accounts. Configuration/message writes use serialized atomic replacement. Each archive retains up to `MAX_MESSAGES_PER_PHONE` (default 100) per conversation and `MAX_TOTAL_MESSAGES` (default 5000) per number. Media limits remain `MAX_MEDIA_FILES` (default 500) and `MAX_MEDIA_SIZE` (default 10 MB per file), independently per number. Old entries are removed at these limits.

Configure secondary webhooks in its **Settings**, or use the `SECONDARY_ACCOUNT_` prefix for its environment settings, for example `SECONDARY_ACCOUNT_WEBHOOK_URL`, `SECONDARY_ACCOUNT_ALERTS_WEBHOOK_URL`, `SECONDARY_ACCOUNT_TELEGRAM_BOT_TOKEN` and `SECONDARY_ACCOUNT_TELEGRAM_CHAT_ID`. Primary destinations are never inherited by the second number. The existing `SECONDARY_WEBHOOK_URL` keeps its original meaning: a mirror destination for the **primary** account, not the second WhatsApp number. With Baileys disabled, the existing primary Evolution webhook workflow still works.

### Authenticated account API

All endpoints require the same admin Basic or Bearer authentication as the existing `/api` routes. Account IDs are exactly `primary` and `secondary`.

Every data/settings endpoint also exists under `/api/accounts/:id/`: for example `/config`, `/contacts`, `/groups`, `/baileys/groups`, `/webhooks/types`, `/alerts/status`, `/events/recent`, `/stats`, `/messages?phone=...`, `/messages/phones`, `/messages/stats`, and `/media/:mediaId`. Mutations, configuration import/export, and message deletion are scoped to that path's account. Unknown account IDs return 404. Legacy `/api/...` paths continue to refer only to the primary account. Forwarded message payloads include `accountId`; media requires authentication and is never served from the other account's store.


| Method | Path | Purpose / JSON body |
| --- | --- | --- |
| GET | `/api/baileys/accounts` | Both connection states and sending permissions |
| GET | `/api/baileys/accounts/:id/status` | Selected account status |
| GET | `/api/baileys/accounts/:id/qrcode` | Selected account QR, when available |
| PATCH | `/api/baileys/accounts/:id/settings` | `{ "sendingEnabled": true }` (strict boolean) |
| POST | `/api/baileys/accounts/:id/connect` | Start or resume selected connection |
| POST | `/api/baileys/accounts/:id/disconnect` | Disconnect, preserving session |
| POST | `/api/baileys/accounts/:id/logout` | Unlink and clear selected session |
| POST | `/api/baileys/accounts/:id/pairing-code` | `{ "phone": "15551234567" }` |
| POST | `/api/baileys/accounts/:id/send` | `{ "to": "+15551234567", "message": "Hello" }` |

Sending returns `403` when that account's switch is off, `409` when Baileys is disabled or that account is disconnected, and `400` for invalid content. A successful response identifies `accountId` and `messageId`; it is not a delivery/read receipt. Existing `/api/baileys/send` remains a **primary-only** alias and respects the primary switch. Existing primary connection endpoints remain supported. Send requests are not retried automatically; if the HTTP result is lost, check WhatsApp before retrying to avoid duplicates.

Run `npm test` for local account isolation, persistence, permission, validation, and HTTP API checks. Tests use fake WhatsApp sockets and never send real messages. Live pairing and delivery must be verified separately with the intended numbers.

For browser regression checks, install Chromium with `npx playwright install chromium`, then run `npm run test:ui`. Alternatively, use an existing browser with `CHROMIUM_PATH=/usr/bin/chromium npm run test:ui`. The suite starts an isolated application with temporary config and simulated WhatsApp connectivity. It checks the original terminal theme, identical tools for both numbers, separate contacts and archives, stale-response isolation, settings writes, independent drafts/results, sender selection, QR/pairing isolation, pending-send controls, lost-response replay, stale status, and layouts from 320px to desktop. Screenshots are saved in `test-results/` (or `UI_ARTIFACT_DIR`). CI runs both test suites.

### Duplicate prevention and pacing

The admin UI supplies a unique `Idempotency-Key` header per send attempt. API clients should do the same and **reuse that key with the same content** if an HTTP response is lost. For 24 hours, a completed request returns its original message ID without another send. Different content with the same key returns `409 REQUEST_ID_CONFLICT`. Concurrent sends from the same account do not queue automatically.

Send intent is persisted **before** contacting WhatsApp in `config/outbound-attempts.json`. If the process crashes mid-send or WhatsApp's response is ambiguous, replay returns `SEND_UNCERTAIN` instead of sending again. Check the phone before deliberately creating a new request. The journal stores content digests, timestamps, account IDs and WhatsApp message IDs, not message bodies or recipient numbers. Keep it with the auth/config volume. Deduplication is scoped to the supplied request key; identical content with a new key is a new request. Entries expire after 24 hours. The browser retains an unresolved request's digest/key across reloads in the same tab on HTTPS/localhost; on insecure HTTP it retains them only in memory.

`OUTBOUND_MIN_INTERVAL_MS` sets a minimum interval between attempts per account (default **10000**, or 10 seconds). Requests during that interval receive `429` with `Retry-After`, and the UI displays a countdown. The guard allows up to 1000 journal entries per account per 24 hours to bound storage. These are application safeguards against accidents, **not WhatsApp-approved sending limits or a guarantee against restrictions**. Only message recipients expecting your messages, honor opt-outs, and consider the official WhatsApp Business Platform for business-critical operation.

This deployment supports **one application process/replica** with one persistent config volume. Do not run overlapping replicas sharing the same WhatsApp sessions or journal. Multi-replica deployment requires a shared transactional store/lock and exclusive ownership of each WhatsApp connection.

### Deploying this update

1. Back up the existing persistent `/app/config` volume using the deployment platform. Preserve the primary account's current `baileys_auth` directory and all existing configuration.
2. Build the Dockerfile from the reviewed commit. It uses Node 24, a locked `npm ci` install, and a slim runtime image; local credentials, config/data, Git metadata and node_modules are excluded from the build context. The container runs Node directly so shutdown signals reach the application.
3. Keep the current config volume mount and secure admin/environment settings, set `BAILEYS_ENABLED=true`, and run one replica. Never replace a live volume with an empty directory. The supplied Compose file uses `./data:/app/config`; an existing platform deployment may use a different volume that must be retained.
4. Check `/health`, admin login, the primary account status, and current incoming filtering. The image includes a health check; a healthy HTTP process does not prove WhatsApp is paired.
5. Stop the old Green API connection for the secondary number before pairing it here. In **Second number**, click Connect and pair using that number's phone. Leave sending off until the displayed phone number is correct.
6. Enable sending for the second number and manually send one message to an intended test recipient. Confirm reception on the destination phone. No live test messages are sent by the automated tests.

For rollback, deploy the previous application image against the preserved volume. Never erase or copy an active session between running replicas. The new account settings and journal are additive; the primary session path is unchanged.
