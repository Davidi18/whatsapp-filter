const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { generateKey } = require('../../scripts/mcp-key');
const root = path.resolve(__dirname, '../..');
const artifacts = process.env.UI_ARTIFACT_DIR || path.join(root, 'test-results');
let app, browser, fixture;

(async () => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'whatsapp-ui-'));
    for (const name of ['server.js', 'package.json', 'handlers', 'services', 'utils', 'public']) {
        await fs.cp(path.join(root, name), path.join(fixture, name), { recursive: true });
    }
    await fs.symlink(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
    for (const account of ['primary', 'secondary']) {
        const directory = path.join(fixture, 'config', ...(account === 'primary' ? [] : ['accounts', account]));
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'contacts.json'), JSON.stringify({
            routingProfiles: { phone: account === 'primary' ? '15551234567' : '15557654321' },
            allowedNumbers: [{ phone: '15559876543', name: account + ' contact', type: 'PERSONAL' }],
            allowedGroups: [{ groupId: '120363000000000000', name: account + ' group', type: 'GENERAL' }],
            typeWebhooks: { GENERAL: 'https://example.invalid/' + account + '/groups' },
            customContactTypes: [account.toUpperCase() + '_ONLY']
        }));
        await fs.writeFile(path.join(directory, 'messages.json'), JSON.stringify({ '15559876543': [{ id: account + '-message', body: account + ' saved conversation', timestamp: new Date().toISOString(), type: 'text', fromMe: false }] }));
        if (account === 'secondary') {
            const media = await require('qrcode').toBuffer('local-attachment-test');
            await fs.mkdir(path.join(directory, 'media'), { recursive: true });
            await fs.writeFile(path.join(directory, 'media', 'fixture.png'), media);
            await fs.writeFile(path.join(directory, 'media_index.json'), JSON.stringify({ 'fixture-media': { fileName: 'fixture.png', mimeType: 'image/png', size: media.length, timestamp: new Date().toISOString() } }));
        }

    }

    const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
    const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
    const password = randomBytes(24).toString('hex');
    const agent = JSON.parse(generateKey(['--name', 'app-integration', '--read', 'secondary']));
    const env = { ...process.env, PORT: String(port), ADMIN_USERNAME: 'ui-test', ADMIN_PASSWORD: password,
        MCP_CLIENTS_JSON: JSON.stringify([agent.client]), MCP_ALLOWED_ORIGINS: '', BASE_URL: 'https://whatsapp-filter.example',
        BAILEYS_ENABLED: 'false', WEBHOOK_URL: 'http://127.0.0.1:9/unused', SECONDARY_WEBHOOK_URL: '', SECONDARY_ACCOUNT_WEBHOOK_URL: '',
        ALERTS_WEBHOOK_URL: '', SLACK_WEBHOOK_URL: '', TELEGRAM_BOT_TOKEN: '', ENABLE_MENTION_DETECTION: 'false' };
    delete env.ALLOWED_IPS;
    app = spawn(process.execPath, ['server.js'], { cwd: fixture, env, stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 100; i++) {
        if (app.exitCode !== null) throw new Error('Test server exited before readiness');
        try { ready = (await fetch(base + '/health')).ok; } catch {}
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(ready, 'Isolated test application must become ready');
    // Exercise the real server mount and credential boundary before UI mocks.
    const mcp = new Client({ name: 'app-integration', version: '1.0.0' });
    try {
        await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
            requestInit: { headers: { Authorization: 'Bearer ' + agent.token } }
        }));
        const saved = await mcp.callTool({ name: 'whatsapp_messages', arguments: { accountId: 'secondary', chatId: '15559876543' } });
        assert.equal(saved.structuredContent.messages[0].body, 'secondary saved conversation');
        assert.equal((await mcp.callTool({ name: 'whatsapp_messages', arguments: { accountId: 'primary', chatId: '15559876543' } })).isError, true);
        assert.equal((await fetch(base + '/api/baileys/accounts', { headers: { Authorization: 'Bearer ' + agent.token } })).status, 401);
        assert.equal((await fetch(base + '/mcp', { headers: { Authorization: 'Basic ' + Buffer.from('ui-test:' + password).toString('base64') } })).status, 401);
    } finally { await mcp.close(); }
    console.log('PASS: real application MCP mount, secondary archive access, account isolation and separate admin/agent credentials.');
    browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const errors = [], dialogs = [], sent = [], keys = [];
    const records = new Set();
    let statusFails = false, qrFails = false, loseResponse = true, releaseSend;
    const sendGate = new Promise(resolve => { releaseSend = resolve; });
    page.on('pageerror', error => { errors.push(error.message); console.error('Browser error:', error.message); });
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
    const accounts = {
        primary: { id: 'primary', label: 'Primary number', enabled: true, sendingEnabled: true, status: 'connected', phoneNumber: '15551234567' },
        secondary: { id: 'secondary', label: 'Second number', enabled: true, sendingEnabled: false, status: 'disconnected', phoneNumber: null }
    };
    const qr = await require('qrcode').toDataURL('local-ui-test-only');
    let releaseOldEvents, oldEventsSeen;
    const oldEventsGate = new Promise(resolve => { releaseOldEvents = resolve; });
    const oldEventsStarted = new Promise(resolve => { oldEventsSeen = resolve; });
    let delayOldEvents = false;
    await page.route('**/api/accounts/primary/events/recent*', async route => {
        if (!delayOldEvents) return route.continue();
        delayOldEvents = false; oldEventsSeen(); await oldEventsGate;
        await route.fulfill({ json: { events: [{ id: 'foreign-event', event: 'MESSAGES_UPSERT', timestamp: new Date().toISOString(), source: '15550000000', action: 'forwarded', messageBody: 'STALE PRIMARY CONTENT', messagePreview: 'STALE PRIMARY CONTENT' }], total: 1 } });
    });
    let releaseContactSave, contactSaveSeen;
    const contactSaveGate = new Promise(resolve => { releaseContactSave = resolve; });
    const contactSaveStarted = new Promise(resolve => { contactSaveSeen = resolve; });
    await page.route('**/api/accounts/secondary/contacts', async route => {
        const response = await route.fetch(); contactSaveSeen(); await contactSaveGate; await route.fulfill({ response });
    });

    await page.route('**/health', async route => {
        const response = await route.fetch();
        const body = await response.json();
        const account = accounts[new URL(route.request().url()).pathname.split('/')[3]];
        body.mode = 'baileys'; body.connection = { status: account.status, phone: account.phoneNumber };
        await route.fulfill({ response, json: body });
    });
    await page.route('**/api/baileys/accounts**', async route => {
        const [id, action] = new URL(route.request().url()).pathname.split('/').filter(Boolean).slice(3);
        let body = { accounts: Object.values(accounts) };
        if (!id && statusFails) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Status temporarily unavailable"}' });
        if (!id) {
            const actual = await (await route.fetch()).json();
            body.matchingAllowlists = actual.matchingAllowlists;
            body.accounts = body.accounts.map(item => ({ ...item, routingRevision: actual.accounts.find(a => a.id === item.id).routingRevision }));
        }
        if (id) {
            const account = accounts[id], data = route.request().postDataJSON();
            if (action === 'settings') { account.sendingEnabled = data.sendingEnabled; body = account; }
            if (action === 'connect') { account.status = 'waiting_qr'; account.hasQRCode = true; body = { success: true }; }
            if (action === 'qrcode') {
                if (qrFails) return route.abort();
                body = { available: true, base64: qr };
            }
            if (action === 'pairing-code') body = { code: '1234-5678' };
            if (action === 'logout' || action === 'disconnect') { account.status = 'disconnected'; account.phoneNumber = null; body = { success: true }; }
            if (action === 'send') {
                const key = route.request().headers()['idempotency-key']; assert.match(key, /^[a-f0-9]{32}$/); keys.push(key);
                if (!records.has(key)) { records.add(key); sent.push({ id, ...data }); }
                body = { success: true, messageId: 'mock-message', replayed: keys.length > 1 };
                if (loseResponse) { loseResponse = false; await sendGate; return route.abort(); }
            }
        }
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.goto(base);
    await page.locator('#loginUsername').fill('ui-test'); await page.locator('#loginPassword').fill(password); await page.locator('#loginBtn').click();
    await page.waitForFunction(() => !document.getElementById('sending-primary').disabled);
    assert.match(await page.locator('#activeWorkspaceLabel').textContent(), /PRIMARY/);
    assert.equal(await page.locator('[data-workspace-view]').count(), 4, 'Four clear tools per number');
    assert.equal(await page.locator('#baileysSection').count(), 0, 'Duplicate primary connection panel removed');
    await page.waitForFunction(() => document.getElementById('connectionBanner').hidden);
    await page.locator('#workspaceTab-contacts').click(); assert(await page.locator('#contactsList').isVisible()); assert(!await page.locator('#eventsList').isVisible());
    await page.locator('#workspaceTab-routing').click(); assert(await page.locator('#webhookSection').isVisible()); assert(!await page.locator('#contactsList').isVisible());
    await page.locator('#workspaceTab-archive').click();
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await page.locator('#workspaceTab-contacts').click();
    assert.match(await page.locator('#contactsList').textContent(), /secondary contact/);
    assert(!/primary contact/.test(await page.locator('#contactsList').textContent()));
    await page.locator('#workspaceTab-archive').click();
    await page.waitForFunction(() => document.getElementById('savedMessagesList').textContent.includes('secondary saved conversation'));
    assert(!/primary saved/.test(await page.locator('#savedMessagesList').textContent()));
    await page.locator('#workspaceTab-send').click();
    assert.equal(await page.locator('#sendAccount').inputValue(), 'secondary');
    assert.equal(await page.locator('#sendAccount').getAttribute('type'), 'hidden', 'No shared sender dropdown');
    assert(await page.locator('#sendAccountButton').isDisabled());
    await page.locator('#workspaceTab-routing').click();
    await page.locator('[data-account=secondary] [data-action=connect]').click();
    await page.locator('#accountQR-secondary img').waitFor();
    assert(!await page.locator('#accountQR-primary img').count());
    await page.locator('#accountPhone-secondary').fill('+1 555 765 4321');
    await page.locator('[data-account=secondary] [data-action=pairing-code]').click();
    await page.waitForFunction(() => document.getElementById('accountCode-secondary').textContent === '1234-5678');
    accounts.secondary.status = 'connected'; accounts.secondary.phoneNumber = '15557654321';
    await page.evaluate(() => loadWhatsAppAccounts());
    await page.waitForFunction(() => document.getElementById('profileStatus-secondary').textContent === 'Connected');
    await checkRoutingIsolation(page, base);
    await page.locator('#workspaceTab-send').click();
    await page.locator('#senderFixButton').click();
    await page.waitForFunction(() => !document.getElementById('sendAccountButton').disabled);
    await page.locator('#sendRecipient').fill('+1 555 987 6543'); await page.locator('#sendText').fill('Secondary draft');
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await page.locator('#workspaceTab-send').click();
    assert.equal(await page.locator('#sendText').inputValue(), '');
    await page.locator('#sendRecipient').fill('+15551112222'); await page.locator('#sendText').fill('Primary draft');
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sendText').inputValue(), 'Secondary draft');
    assert.equal(await page.locator('#sendRecipient').inputValue(), '+1 555 987 6543');
    assert.match(await page.locator('#composerPhone').textContent(), /15557654321/);
    await page.locator('#sendAccountButton').click();
    assert(await page.locator('#accountTab-primary').isDisabled()); assert(await page.locator('#sendText').isDisabled());
    assert(await page.locator('#sending-secondary').isDisabled());
    assert(await page.locator('[data-account=secondary] [data-action=logout]').isDisabled());
    releaseSend();
    await page.waitForFunction(() => document.getElementById('sendAccountResult').textContent.includes('Could not confirm'));
    assert.match(dialogs.at(-1), /Second number.*15557654321.*15559876543/);
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sendText').inputValue(), 'Primary draft');
    assert(!await page.locator('#sendAccountResult').isVisible(), 'Secondary result must not appear in primary workspace');
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    assert(await page.locator('#sendAccountResult').isVisible());
    await page.reload();
    await page.locator('#workspaceTab-send').click();
    await page.waitForFunction(() => !document.getElementById('sendAccountButton').disabled);
    assert.match(await page.locator('#activeWorkspaceLabel').textContent(), /SECOND/, 'Remember selected workspace on reload');
    await page.locator('#sendRecipient').fill('+1 555 987 6543'); await page.locator('#sendText').fill('Secondary draft');
    await page.locator('#sendAccountButton').click();
    await page.waitForFunction(() => document.getElementById('sendAccountResult').textContent.includes('Previously sent'));
    assert.equal(keys[0], keys[1]); assert.deepEqual(sent, [{ id: 'secondary', to: '+15559876543', message: 'Secondary draft' }]);
    assert.match(await page.locator('#sendAccountButton').textContent(), /Wait/);
    assert(!await page.locator('#tabDraft-secondary').isVisible(), 'A completed message is no longer a draft');
    assert(await page.locator('#sending-primary').isChecked());
    statusFails = true;
    await page.evaluate(() => loadWhatsAppAccounts());
    await page.locator('#accountsLoadError').waitFor({ state: 'visible' });
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await page.locator('#workspaceTab-send').click();
    await page.waitForTimeout(1200); // Verify the countdown renderer cannot re-enable stale sending.
    assert(await page.locator('#sendAccountButton').isDisabled()); assert(await page.locator('#sending-primary').isDisabled());
    statusFails = false; await page.locator('#refreshAccountsButton').click();
    await page.waitForFunction(() => !document.getElementById('sendAccountButton').disabled);
    await page.locator('#accountTab-primary').focus(); await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#accountTab-secondary').getAttribute('aria-selected'), 'true');
    await page.locator('#workspaceTab-routing').click();
    await page.locator('#sending-secondary').uncheck();
    await page.waitForFunction(() => document.getElementById('permissionLabel-secondary').textContent === 'Sending paused');
    await fs.mkdir(artifacts, { recursive: true });
    await page.waitForFunction(() => !document.getElementById('toast').classList.contains('show'));

    if (await page.locator('#connectionDetails-secondary').getAttribute('open') !== null) await page.locator('#connectionDetails-secondary summary').click();
    await page.locator('#workspaceTab-archive').click();
    await page.waitForFunction(() => document.getElementById('savedMessagesList').textContent.includes('secondary saved conversation'));
    await page.locator('#mainTerminal').screenshot({ path: path.join(artifacts, 'secondary-desktop.png') });
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await page.locator('#workspaceTab-archive').click();
    await page.waitForFunction(() => document.getElementById('savedMessagesList').textContent.includes('primary saved conversation'));
    await page.locator('#mainTerminal').screenshot({ path: path.join(artifacts, 'primary-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.getElementById('savedMessagesList').textContent.includes('secondary saved conversation'));
    await page.locator('#mainTerminal').screenshot({ path: path.join(artifacts, 'secondary-mobile.png') });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout must not overflow horizontally');
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.getElementById('savedMessagesList').textContent.includes('primary saved conversation'));
    await page.locator('#mainTerminal').screenshot({ path: path.join(artifacts, 'primary-mobile.png') });
    for (const width of [320, 360, 390, 480, 700, 768, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        for (const account of ['primary', 'secondary']) {
            await page.locator(`#accountTab-${account}`).click();
            await page.locator('#workspaceData').waitFor({ state: 'visible' });
            for (const view of ['archive', 'contacts', 'routing', 'send']) {
                await page.locator(`#workspaceTab-${view}`).click();
                assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${account} ${view} must fit at ${width}px`);
            }
            await page.locator('#workspaceTab-archive').click();
            await page.locator('#activityDetails').evaluate(details => { details.open = true; });
            assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Activity log must fit at ${width}px`);
            await page.locator('#activityDetails').evaluate(details => { details.open = false; });
        }
    }
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    accounts.secondary.status = 'waiting_qr'; accounts.secondary.hasQRCode = true; qrFails = true;
    await page.evaluate(() => loadWhatsAppAccounts());
    await page.waitForFunction(() => document.getElementById('accountQR-secondary').textContent.includes('Could not load'));
    assert.equal(await page.locator('#profileStatus-primary').textContent(), 'Connected');
    await page.locator('#workspaceTab-routing').click();
    await page.locator('[data-account=secondary] [data-action=logout]').click();
    assert.match(dialogs.at(-1), /Unlink Second number.*15557654321/);
    assert.equal(accounts.primary.status, 'connected');
    assert.deepEqual(await page.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(el => el.id); return ids.filter((id, i) => ids.indexOf(id) !== i); }), []);
    const theme = await page.evaluate(() => ({ font: getComputedStyle(document.body).fontFamily, background: getComputedStyle(document.body).backgroundImage, header: getComputedStyle(document.querySelector('.header')).backgroundColor }));
    assert.match(theme.font, /Orbitron/); assert.match(theme.background, /linear-gradient/); assert.equal(theme.header, 'rgb(0, 255, 159)');
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceTab-archive').click();
    delayOldEvents = true;
    const oldLoad = page.evaluate(() => loadRecentEvents());
    await oldEventsStarted;
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceTab-archive').click();
    releaseOldEvents(); await oldLoad;
    assert(!/STALE PRIMARY CONTENT/.test(await page.locator('#eventsList').textContent()), 'Late primary responses cannot appear under the second number');
    await page.locator('#workspaceTab-contacts').click();
    await page.locator('#phoneInput').fill('+15551112222'); await page.locator('#nameInput').fill('Secondary Added');
    await page.locator('.form-contact .btn').click();
    await contactSaveStarted;
    assert(await page.locator('#accountTab-primary').isDisabled(), 'Settings writes lock account switching');
    releaseContactSave();
    await page.waitForFunction(() => !document.getElementById('accountTab-primary').disabled);
    await page.waitForFunction(() => document.getElementById('contactsList').textContent.includes('Secondary Added'));
    await page.evaluate(() => loadWhatsAppAccounts());
    await page.waitForFunction(() => document.getElementById('allowlistMatch').textContent.includes('same saved group IDs'));
    await page.locator('#accountTab-primary').click();
    await page.locator('#workspaceTab-contacts').click();
    assert(!/Secondary Added/.test(await page.locator('#contactsList').textContent()));
    await page.locator('#accountTab-secondary').click();
    await page.locator('#workspaceTab-contacts').click();
    assert.match(await page.locator('#contactsList').textContent(), /Secondary Added/);
    const mediaRequest = page.waitForRequest(request => request.url().endsWith('/api/accounts/secondary/media/fixture-media'));
    await page.evaluate(() => {
        const image = document.createElement('img'); image.dataset.mediaId = 'fixture-media'; image.id = 'mediaProbe'; image.hidden = true;
        document.body.append(image); void hydrateWorkspaceMedia(document.body);
    });
    assert.match((await mediaRequest).headers().authorization, /^Bearer /);
    await page.waitForFunction(() => document.getElementById('mediaProbe').naturalWidth > 0);
    assert.match(await page.locator('#mediaProbe').getAttribute('src'), /^blob:/);
    await page.locator('#mediaProbe').evaluate(image => image.remove());
    // A second tab can clear the shared token before this tab's next request.
    await page.evaluate(() => localStorage.removeItem('filter_auth_token'));
    await page.locator('#accountTab-primary').click();
    assert(!/secondary contact/.test(await page.locator('#contactsList').textContent()), 'Must clear previous contacts even if the session is gone');
    assert(!/secondary group/.test(await page.locator('#groupsList').textContent()), 'Must clear previous groups even if the session is gone');
    assert(await page.locator('#workspaceData').isHidden());
    assert(await page.locator('#loginScreen').isVisible());
    assert.deepEqual(errors, []);
    console.log('PASS: original terminal theme, identical tools for both accounts, separate contacts and saved conversations, isolated drafts/results, correct sender, in-flight switching lock, QR/pairing isolation, lost-response replay, stale-status protection, keyboard tabs, mobile layout, targeted unlink, stale response isolation and scoped settings writes.');
})().catch(async error => { console.error(error); process.exitCode = 1; await fs.mkdir(artifacts, { recursive: true }); await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {}); }).finally(async () => {
    if (browser) await browser.close();
    if (app && app.exitCode === null) {
        const ended = once(app, 'exit'); app.kill('SIGTERM');
        const kill = setTimeout(() => app.kill('SIGKILL'), 5000); await ended; clearTimeout(kill);
    }
    if (fixture) await fs.rm(fixture, { recursive: true, force: true });
});

async function checkRoutingIsolation(page, base) {
    const click = selector => page.locator(selector).click();
    const switchTo = async id => {
        await click('#accountTab-' + id);
        await page.locator('#workspaceData').waitFor({ state: 'visible' });
    };
    const assertLists = async (id, phone) => {
        for (const kind of ['contact', 'group']) {
            const row = page.locator('#' + kind + 'sList .contact-name');
            assert(await row.first().isVisible());
            assert.deepEqual(await row.allTextContents(), [id + ' ' + kind]);
            assert.equal(await page.locator('#' + kind + 'Count').textContent(), '1');
        }
        assert.deepEqual(await page.locator('.list-owner [data-workspace-owner]').allTextContents(), [phone, phone]);
        assert.match(await page.locator('#allowlistMatch').textContent(), /same saved contact numbers and group IDs/);
        assert((await page.locator('#allowlistMatch').textContent()).includes(phone));
        assert.deepEqual(await page.locator('#typeInput option').allTextContents(), ['PERSONAL', 'BUSINESS', 'VIP', 'TEMP', id.toUpperCase() + '_ONLY']);
    };
    await click('#workspaceTab-contacts');
    await assertLists('secondary', '+15557654321');
    // Live import uses the selected socket, even for groups outside the allowlist.
    await page.route('**/api/accounts/*/baileys/groups', route => {
        const id = new URL(route.request().url()).pathname.split('/')[3];
        return route.fulfill({ headers: { 'X-WhatsApp-Account': id },
            json: { groups: [{ groupId: '120363000000000001', subject: id + ' available group', participants: 3 }] } });
    });
    async function checkPicker(id) {
        await click('#importGroupsBtn');
        await page.locator('#waGroupsBody .wa-group-name').waitFor();
        assert.equal(await page.locator('#waGroupsBody .wa-group-name').textContent(), id + ' available group');
        await click('#waGroupsModal .event-modal-close');
    }
    await checkPicker('secondary');
    await page.locator('#contactSearchInput').fill('missing');
    await switchTo('primary');
    await assertLists('primary', '+15551234567');
    assert.equal(await page.locator('#waGroupsBody').textContent(), '');
    await checkPicker('primary');
    assert.equal(await page.locator('#contactSearchInput').inputValue(), '');
    await click('#workspaceTab-routing');
    await click('#webhookSection .section-header');
    await click('#typeWebhooksSection .section-header');
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), 'http://127.0.0.1:9/unused');
    assert(await page.locator('#saveWebhookButton').isDisabled());
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), 'https://example.invalid/primary/groups');
    await switchTo('secondary');
    assert(await page.locator('#webhookUrlInput').isVisible());
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), '');
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), 'https://example.invalid/secondary/groups');
    assert.equal(await page.locator('.routing-scope [data-workspace-owner]').textContent(), '+15557654321');
    assert.equal(await page.locator('#routingAllowlist').textContent(), '1 contact · 1 group →');
    const target = 'https://example.invalid/secondary/saved';
    const save = async (path, button) => {
        const saved = page.waitForResponse(res => res.url() === base + '/api/accounts/secondary/' + path && res.request().method() === 'POST');
        await click(button);
        const response = await saved;
        assert.equal(response.request().headers()['x-whatsapp-account'], 'secondary');
        assert(response.request().headers()['x-routing-revision']);
        assert.equal(response.headers()['x-routing-revision'], response.request().headers()['x-routing-revision']);
        assert.equal(response.headers()['x-whatsapp-account'], 'secondary');
        assert(response.ok());
    };
    await page.locator('#webhookUrlInput').fill(target);
    const reloaded = page.waitForResponse(base + '/api/accounts/secondary/config');
    await save('webhook', '#saveWebhookButton');
    await reloaded;
    await page.waitForFunction(() => document.getElementById('webhookStatusBadge').textContent === 'CONFIGURED');
    await page.locator('#typeWebhook_GENERAL').fill(target + '/groups');
    await save('webhooks/types', '#typeWebhooksSection button[onclick="saveTypeWebhooks()"]');
    await switchTo('primary');
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), 'http://127.0.0.1:9/unused');
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), 'https://example.invalid/primary/groups');
    await switchTo('secondary');
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), target);
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), target + '/groups');
    await fs.mkdir(artifacts, { recursive: true });
    await page.locator('#mainTerminal').screenshot({ path: path.join(artifacts, 'account-routing.png') });
    await click('#routingAllowlist');
    await assertLists('secondary', '+15557654321');

    // Simulate a stale cache returning the previous number's data at a new URL.
    await page.route('**/api/accounts/primary/config', async route => {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({ response, json: { ...body, accountId: 'secondary',
            contacts: [{ name: 'Wrong number' }], groups: [{ name: 'Wrong group' }] } });
    }, { times: 1 });
    await click('#accountTab-primary');
    await page.waitForFunction(() => document.getElementById('workspaceDataNoticeText').textContent.includes('Could not load'));
    assert(await page.locator('#workspaceData').isHidden());
    assert(await page.locator('#saveWebhookButton').isDisabled());
    for (const id of ['contactsList', 'groupsList', 'typeWebhooksList']) assert.equal(await page.locator('#' + id).textContent(), '');
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), '');
    // The slot alone is insufficient when a different phone was linked to it.
    await page.route('**/api/accounts/primary/config', async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.routing.phone = '15557654321';
        await route.fulfill({ response, json: body });
    }, { times: 1 });
    const mismatched = page.waitForResponse(base + '/api/accounts/primary/config');
    await click('#workspaceDataNotice button');
    await mismatched;
    await page.waitForFunction(() => document.getElementById('workspaceDataNoticeText').textContent.includes('Could not load'));
    assert(await page.locator('#workspaceData').isHidden());
    assert.equal(await page.locator('#contactsList').textContent(), '');
    assert.equal(await page.locator('#groupsList').textContent(), '');
    await click('#workspaceDataNotice button');
    await page.locator('#workspaceData').waitFor({ state: 'visible' });
    await assertLists('primary', '+15551234567');

    // A delayed response cannot replace the selected number's data after a switch.
    let release, started;
    const gate = new Promise(resolve => { release = resolve; });
    const pending = new Promise(resolve => { started = resolve; });
    await page.route('**/api/accounts/secondary/config', async route => {
        const response = await route.fetch();
        started(); await gate;
        await route.fulfill({ response });
    }, { times: 1 });
    await click('#accountTab-secondary');
    await pending;
    assert(await page.locator('#workspaceData').isHidden());
    assert.equal(await page.locator('#contactsList').textContent(), '');
    assert.equal(await page.locator('#groupsList').textContent(), '');
    await switchTo('primary');
    const completed = page.waitForResponse(base + '/api/accounts/secondary/config');
    release();
    await (await completed).finished();
    await assertLists('primary', '+15551234567');
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), 'https://example.invalid/primary/groups');
    await switchTo('secondary');
    await assertLists('secondary', '+15557654321');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#mainTerminal').screenshot({ path: path.join(artifacts, 'account-contacts-mobile.png') });
    await click('#separateListButton');
    await page.waitForFunction(() => document.getElementById('separateListButton').textContent === 'Restore previous list' &&
        !document.getElementById('workspaceData').hidden);
    assert.equal(await page.locator('#contactsList .contact-item').count(), 0);
    assert.equal(await page.locator('#groupsList .contact-item').count(), 0);
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), '');
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), '');
    assert.equal(await page.locator('#typeWebhook_SECONDARY_ONLY').count(), 0);
    await switchTo('primary');
    assert.equal(await page.locator('#contactsList .contact-name').textContent(), 'primary contact');
    assert.equal(await page.locator('#groupsList .contact-name').textContent(), 'primary group');
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), 'https://example.invalid/primary/groups');
    await switchTo('secondary');
    assert.equal(await page.locator('#contactsList .contact-item').count(), 0);
    await click('#separateListButton');
    await page.waitForFunction(() => document.getElementById('contactsList').textContent.includes('secondary contact') &&
        !document.getElementById('workspaceData').hidden);
    assert.equal(await page.locator('#groupsList .contact-name').textContent(), 'secondary group');
    assert.equal(await page.locator('#webhookUrlInput').inputValue(), target);
    assert.equal(await page.locator('#typeWebhook_GENERAL').inputValue(), target + '/groups');
    await page.setViewportSize({ width: 1440, height: 1100 });
    console.log('PASS: contacts, groups and webhooks stay with the selected number through writes, delayed loads and mismatched responses.');
}
