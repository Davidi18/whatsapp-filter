const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const artifacts = process.env.UI_ARTIFACT_DIR || path.join(root, 'test-results');
let app, browser, fixture;

(async () => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'whatsapp-ui-'));
    for (const name of ['server.js', 'package.json', 'handlers', 'services', 'utils', 'public']) {
        await fs.cp(path.join(root, name), path.join(fixture, name), { recursive: true });
    }
    await fs.symlink(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
    const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
    const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
    const password = randomBytes(24).toString('hex');
    const env = { ...process.env, PORT: String(port), ADMIN_USERNAME: 'ui-test', ADMIN_PASSWORD: password,
        BAILEYS_ENABLED: 'false', WEBHOOK_URL: 'http://127.0.0.1:9/unused', SECONDARY_WEBHOOK_URL: '',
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
    browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const errors = [], dialogs = [], sent = [], keys = [];
    const records = new Set();
    let statusFails = false, qrFails = false, loseResponse = true, releaseSend;
    const sendGate = new Promise(resolve => { releaseSend = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
    const accounts = {
        primary: { id: 'primary', label: 'Primary number', enabled: true, sendingEnabled: true, status: 'connected', phoneNumber: '15551234567' },
        secondary: { id: 'secondary', label: 'Second number', enabled: true, sendingEnabled: false, status: 'disconnected', phoneNumber: null }
    };
    const qr = await require('qrcode').toDataURL('local-ui-test-only');
    await page.route('**/health', async route => {
        const response = await route.fetch();
        const body = await response.json();
        body.mode = 'baileys'; body.connection = { status: accounts.primary.status, phone: accounts.primary.phoneNumber };
        await route.fulfill({ response, json: body });
    });
    await page.route('**/api/baileys/accounts**', async route => {
        const [id, action] = new URL(route.request().url()).pathname.split('/').filter(Boolean).slice(3);
        let body = { accounts: Object.values(accounts) };
        if (!id && statusFails) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Status temporarily unavailable"}' });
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
    assert(await page.locator('#workspace-primary').isVisible());
    assert(!await page.locator('#workspace-secondary').isVisible());
    assert.equal(await page.locator('#baileysSection').count(), 0, 'Duplicate primary connection panel removed');
    await page.waitForFunction(() => document.getElementById('connectionBanner').hidden);
    await page.locator('#primaryTab-contacts').click(); assert(await page.locator('#contactsList').isVisible()); assert(!await page.locator('#eventsList').isVisible());
    await page.locator('#primaryTab-routing').click(); assert(await page.locator('#webhookSection').isVisible()); assert(!await page.locator('#contactsList').isVisible());
    await page.locator('#primaryTab-activity').click();
    await page.locator('#accountTab-secondary').click();
    assert(!await page.locator('#eventsList').isVisible()); assert(!await page.locator('#webhookSection').isVisible());
    assert.equal(await page.locator('#sendAccount').inputValue(), 'secondary');
    assert.equal(await page.locator('#sendAccount').getAttribute('type'), 'hidden', 'No shared sender dropdown');
    assert(await page.locator('#sendAccountButton').isDisabled());
    await page.locator('#senderFixButton').click();
    await page.locator('#accountQR-secondary img').waitFor();
    assert(!await page.locator('#accountQR-primary img').count());
    await page.locator('#accountPhone-secondary').fill('+1 555 765 4321');
    await page.locator('[data-account=secondary] [data-action=pairing-code]').click();
    await page.waitForFunction(() => document.getElementById('accountCode-secondary').textContent === '1234-5678');
    accounts.secondary.status = 'connected'; accounts.secondary.phoneNumber = '15557654321';
    await page.evaluate(() => loadWhatsAppAccounts());
    await page.waitForFunction(() => document.getElementById('profileStatus-secondary').textContent === 'Connected');
    await page.locator('#senderFixButton').click();
    await page.waitForFunction(() => !document.getElementById('sendAccountButton').disabled);
    await page.locator('#sendRecipient').fill('+1 555 987 6543'); await page.locator('#sendText').fill('Secondary draft');
    await page.locator('#accountTab-primary').click();
    await page.locator('#primaryCompose summary').click();
    assert.equal(await page.locator('#sendText').inputValue(), '');
    await page.locator('#sendRecipient').fill('+15551112222'); await page.locator('#sendText').fill('Primary draft');
    await page.locator('#accountTab-secondary').click();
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
    assert.equal(await page.locator('#sendText').inputValue(), 'Primary draft');
    assert(!await page.locator('#sendAccountResult').isVisible(), 'Secondary result must not appear in primary workspace');
    await page.locator('#accountTab-secondary').click();
    assert(await page.locator('#sendAccountResult').isVisible());
    await page.reload();
    await page.waitForFunction(() => !document.getElementById('sendAccountButton').disabled);
    assert(await page.locator('#workspace-secondary').isVisible(), 'Remember selected workspace on reload');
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
    await page.locator('#primaryCompose summary').click();
    await page.waitForTimeout(1200); // Verify the countdown renderer cannot re-enable stale sending.
    assert(await page.locator('#sendAccountButton').isDisabled()); assert(await page.locator('#sending-primary').isDisabled());
    statusFails = false; await page.locator('#refreshAccountsButton').click();
    await page.waitForFunction(() => !document.getElementById('sendAccountButton').disabled);
    await page.locator('#accountTab-primary').focus(); await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#accountTab-secondary').getAttribute('aria-selected'), 'true');
    await page.locator('#sending-secondary').uncheck();
    await page.waitForFunction(() => document.getElementById('permissionLabel-secondary').textContent === 'Sending paused');
    await fs.mkdir(artifacts, { recursive: true });
    await page.waitForFunction(() => !document.getElementById('toast').classList.contains('show'));
    await page.locator('#toast').waitFor({ state: 'hidden' });
    if (await page.locator('#connectionDetails-secondary').getAttribute('open') !== null) await page.locator('#connectionDetails-secondary summary').click();
    await page.locator('#whatsappAccountsSection').screenshot({ path: path.join(artifacts, 'secondary-desktop.png') });
    await page.locator('#accountTab-primary').click();
    await page.locator('#primaryCompose summary').click();
    await page.locator('#whatsappAccountsSection').screenshot({ path: path.join(artifacts, 'primary-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#accountTab-secondary').click();
    await page.locator('#whatsappAccountsSection').screenshot({ path: path.join(artifacts, 'secondary-mobile.png') });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout must not overflow horizontally');
    await page.locator('#accountTab-primary').click();
    await page.locator('#whatsappAccountsSection').screenshot({ path: path.join(artifacts, 'primary-mobile.png') });
    for (const view of ['activity', 'contacts', 'routing']) {
        await page.locator(`#primaryTab-${view}`).click();
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Primary ${view} must fit on mobile`);
    }
    await page.locator('#accountTab-secondary').click();
    accounts.secondary.status = 'waiting_qr'; accounts.secondary.hasQRCode = true; qrFails = true;
    await page.evaluate(() => loadWhatsAppAccounts());
    await page.waitForFunction(() => document.getElementById('accountQR-secondary').textContent.includes('Could not load'));
    assert.equal(await page.locator('#profileStatus-primary').textContent(), 'Connected');
    await page.locator('[data-account=secondary] [data-action=logout]').click();
    assert.match(dialogs.at(-1), /Unlink Second number.*15557654321/);
    assert.equal(accounts.primary.status, 'connected');
    assert.deepEqual(await page.evaluate(() => { const ids = [...document.querySelectorAll('[id]')].map(el => el.id); return ids.filter((id, i) => ids.indexOf(id) !== i); }), []);
    assert.deepEqual(errors, []);
    console.log('PASS: account workspaces, primary tool navigation, isolated drafts/results, correct sender, in-flight switching lock, QR/pairing isolation, lost-response replay, stale-status protection, keyboard tabs, mobile layout and targeted unlink.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    if (browser) await browser.close();
    if (app && app.exitCode === null) {
        const ended = once(app, 'exit'); app.kill('SIGTERM');
        const kill = setTimeout(() => app.kill('SIGKILL'), 5000); await ended; clearTimeout(kill);
    }
    if (fixture) await fs.rm(fixture, { recursive: true, force: true });
});
