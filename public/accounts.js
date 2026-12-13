(() => {
    const ids = ['primary', 'secondary'];
    const labels = { primary: 'Primary number', secondary: 'Second number' };
    const state = new Map();
    const busy = new Set();
    const cooldowns = new Map();
    const pendingRequests = new Map();
    const drafts = new Map();
    const views = new Map();
    const form = document.getElementById('accountSendForm');
    let active = 'primary';
    let revision = 0;
    let session = 0;
    let sending = false;
    let loading = false;
    let lastFreshAt = 0;
    let refreshFailed = false;
    let matchingAllowlists = {};
    try {
        const saved = sessionStorage.getItem('active-whatsapp-account');
        if (ids.includes(saved)) active = saved;
    } catch {}
    const el = id => document.getElementById(id);
    const text = (id, value) => { if (el(id).textContent !== value) el(id).textContent = value; };
    const fresh = () => !refreshFailed && Date.now() - lastFreshAt < 20000;
    const phone = account => account?.phoneNumber ? '+' + account.phoneNumber.replace(/^\+/, '') : 'No number connected';
    function matchesRoutingPhone(routing) {
        const account = state.get(active);
        return !account?.phoneNumber || phone(account) === '+' + routing.phone;
    }
    const identity = id => `${labels[id]}${state.get(id)?.phoneNumber ? ' (' + phone(state.get(id)) + ')' : ''}`;
    const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    for (const id of ids) {
        el(`accountPanel-${id}`).innerHTML = `
            <div class="account-profile" data-account="${id}">
                <div class="profile-identity"><div><span class="workspace-eyebrow">${labels[id]}</span><h3 id="profilePhone-${id}">Loading number…</h3></div><span id="profileStatus-${id}" class="connection-pill">Checking</span></div>
                <p class="profile-purpose">Receives and saves messages from this number’s allowed contacts and groups.</p>
                <label class="permission-control" for="sending-${id}"><span><strong id="permissionLabel-${id}">Checking sending permission</strong><small>Allow the app to send from this number</small></span><span class="switch-track"><input type="checkbox" role="switch" id="sending-${id}" aria-label="Allow app to send from ${labels[id].toLowerCase()}" disabled><span aria-hidden="true"></span></span></label>
                <details class="account-connection" id="connectionDetails-${id}">
                    <summary>Connection settings <span aria-hidden="true">⌄</span></summary>
                    <p id="connectionHelp-${id}" class="account-help"></p>
                    <div class="account-controls"><button class="btn" type="button" data-action="connect">Connect number</button><button class="btn btn-quiet" type="button" data-action="disconnect">Disconnect</button></div>
                    <div class="account-qr" id="accountQR-${id}" hidden></div>
                    <div class="account-pairing" id="accountPairing-${id}" hidden>
                        <label for="accountPhone-${id}">Or link with a phone number</label><input class="input-field" type="tel" id="accountPhone-${id}" placeholder="Country code + number" autocomplete="off">
                        <button class="btn btn-quiet" type="button" data-action="pairing-code">Get pairing code</button><span class="account-code" id="accountCode-${id}" aria-live="polite"></span>
                        <p class="field-hint">WhatsApp → Linked Devices → Link with phone number.</p>
                    </div>
                    <div class="account-unlink"><button class="text-danger" type="button" data-action="logout">Unlink this number</button><span>Removes this connection. Pair again to reconnect.</span></div>
                </details>
            </div>`;
        el(`sending-${id}`).addEventListener('change', event => toggleSending(id, event.target.checked));
        el(`accountPanel-${id}`).querySelectorAll('[data-action]').forEach(button => {
            button.disabled = true;
            button.addEventListener('click', () => accountAction(id, button.dataset.action));
        });
    }

    function statusView(account) {
        if (!account) return { label: 'Checking', tone: 'muted' };
        if (!fresh()) return { label: 'Status unavailable', tone: 'warning' };
        if (!account.enabled) return { label: account.id === 'primary' ? 'Webhook mode' : 'Not enabled', tone: 'muted' };
        if (account.requiresRepair) return { label: 'Re-pair needed', tone: 'warning' };
        return ({ connected: { label: 'Connected', tone: 'success' }, waiting_qr: { label: 'Pair your phone', tone: 'warning' }, connecting: { label: 'Connecting', tone: 'info' } })[account.status] || { label: 'Disconnected', tone: 'muted' };
    }
    function renderAccount(id) {
        const account = state.get(id);
        const view = statusView(account);
        for (const prefix of ['tabStatus', 'profileStatus']) {
            text(`${prefix}-${id}`, view.label);
            el(`${prefix}-${id}`).dataset.tone = view.tone;
        }
        const number = account ? !account.enabled && id === 'primary' ? 'Incoming webhook' : phone(account) : 'Loading number…';
        text(`tabPhone-${id}`, number);
        text(`profilePhone-${id}`, number);
        const checkbox = el(`sending-${id}`);
        if (!busy.has(id)) checkbox.checked = !!account?.sendingEnabled;
        checkbox.disabled = sending || !fresh() || busy.has(id) || !account?.enabled;
        text(`permissionLabel-${id}`, !account ? 'Checking permission' : account.sendingEnabled ? 'Sending enabled' : 'Sending paused');
        el(`accountPanel-${id}`).querySelectorAll('[data-action]').forEach(button => {
            const action = button.dataset.action;
            button.disabled = sending || !fresh() || busy.has(id) || !account?.enabled ||
                (action === 'connect' && ['connected', 'connecting'].includes(account?.status)) ||
                (action === 'disconnect' && account?.status === 'disconnected');
        });
        const waiting = account?.status === 'waiting_qr';
        el(`accountPairing-${id}`).hidden = !waiting;
        if (!waiting) {
            text(`accountCode-${id}`, '');
            el(`accountQR-${id}`).replaceChildren();
            el(`accountQR-${id}`).hidden = true;
        }
        text(`connectionHelp-${id}`, !account?.enabled ? 'Direct WhatsApp connections are disabled on this server.' : account.status === 'connected' ? 'Disconnect keeps the linked session so you can reconnect later.' : waiting ? 'Use WhatsApp on this number’s phone to scan the QR code or enter a pairing code.' : account.requiresRepair ? 'This number needs to be paired again. Unlink it below, then connect and pair your phone.' : 'Connect this number to link WhatsApp. Your other number stays connected.');
        if (account?.enabled && account.status !== 'connected' && el(`connectionDetails-${id}`).dataset.lastStatus !== account.status) {
            el(`connectionDetails-${id}`).open = true;
        }
        if (account?.status === 'connected' && el(`connectionDetails-${id}`).dataset.lastStatus && el(`connectionDetails-${id}`).dataset.lastStatus !== 'connected') {
            el(`connectionDetails-${id}`).open = false;
        }
        el(`connectionDetails-${id}`).dataset.lastStatus = account?.status || '';
        if (id === active) el('importGroupsBtn').classList.toggle('hidden', !account?.enabled);
    }
    function renderAllowlistMatch() {
        const { contacts, groups } = matchingAllowlists;
        const notice = el('allowlistMatch');
        notice.hidden = !fresh() || !(contacts || groups) || !['contacts', 'routing'].includes(views.get(active));
        const lists = [contacts && 'contact numbers', groups && 'group IDs'].filter(Boolean).join(' and ');
        text('allowlistMatch', notice.hidden ? '' : `Both accounts have the same saved ${lists}. Changes here apply only to ${identity(active)}.`);
    }
    function renderSender() {
        const account = state.get(active);
        const wait = Math.max(0, Math.ceil(((cooldowns.get(active) || 0) - Date.now()) / 1000));
        const ready = fresh() && account?.enabled && account.sendingEnabled && account.status === 'connected';
        el('sendAccountButton').disabled = !ready || sending || wait > 0 || busy.has(active);
        text('sendAccountButton', sending ? 'Sending…' : !fresh() ? 'Refresh status to send' : !account?.enabled ? 'Sending unavailable' : account.status !== 'connected' ? 'Connect to send' : !account.sendingEnabled ? 'Sending paused' : wait ? `Wait ${wait}s` : 'Send message');
        for (const id of ['sendRecipient', 'sendText']) el(id).disabled = sending;
        document.querySelectorAll('[data-account-tab]').forEach(button => { button.disabled = sending || workspaceMutationCount > 0; });
        text('activeWorkspaceLabel', labels[active].toUpperCase());
        text('activeWorkspacePhone', account ? phone(account) : 'Loading number…');
        renderAllowlistMatch();
        document.querySelectorAll('[data-workspace-owner]').forEach(node => {
            const owner = loadedRouting?.phone ? '+' + loadedRouting.phone : account?.phoneNumber ? phone(account) : labels[active];
            if (node.textContent !== owner) node.textContent = owner;
        });
        const connection = statusView(account);
        text('activeWorkspaceStatus', connection.label); el('activeWorkspaceStatus').dataset.tone = connection.tone;
        text('composerAccountLabel', labels[active]);
        text('composerPhone', account ? phone(account) : 'Loading number…');
        text('composerPermission', !fresh() ? 'Checking' : account?.sendingEnabled ? 'Sending on' : 'Sending paused');
        el('composerPermission').dataset.enabled = String(fresh() && !!account?.sendingEnabled);
        let guidance = 'Messages go only from the number shown above. You can review the sender before confirming.';
        let fix = '';
        if (!fresh()) { guidance = 'Connection status is unavailable. Refresh it before sending; your draft stays here.'; fix = 'Refresh status'; }
        else if (!account?.enabled) guidance = 'Direct sending is not enabled on this server. Incoming webhook filtering remains available in the primary workspace.';
        else if (account.status !== 'connected') { guidance = account.status === 'waiting_qr' ? 'Pair this number using its QR code or pairing code in Connection settings.' : account.status === 'connecting' ? 'Connecting this number. You can write your draft while you wait.' : 'Connect this number before sending. Your draft stays in this workspace.'; if (!['waiting_qr', 'connecting'].includes(account.status)) fix = 'Connect number'; }
        else if (!account.sendingEnabled) { guidance = 'Sending is paused for this number. Enable it when you are ready to send.'; fix = 'Enable sending'; }
        else if (wait) guidance = `You can send another message from this number in ${wait} seconds.`;
        text('senderSummaryText', guidance);
        text('senderFixButton', fix);
        el('senderFixButton').hidden = !fix;
        el('senderFixButton').disabled = sending || busy.has(active) || loading;
        el('senderSummary').dataset.ready = String(ready && !wait);
    }
    function updateDraft() {
        drafts.set(active, { recipient: el('sendRecipient').value, message: el('sendText').value, result: el('sendAccountResult').textContent, resultTone: el('sendAccountResult').dataset.tone });
        for (const id of ids) {
            const draft = drafts.get(id);
            el(`tabDraft-${id}`).hidden = !draft?.message && (!draft?.recipient || draft.resultTone === 'success');
        }
        text('messageCount', `${el('sendText').value.length.toLocaleString('en')} / 10,000`);
    }
    function selectAccount(id, save = true) {
        if (!ids.includes(id) || sending || workspaceMutationCount > 0) return;
        const changed = id !== active;
        const previousView = views.get(active);
        if (save) updateDraft();
        active = id;
        el('sendAccount').value = id;
        try { sessionStorage.setItem('active-whatsapp-account', id); } catch {}
        document.querySelectorAll('[data-account-tab]').forEach(button => {
            const selected = button.dataset.accountTab === id;
            button.setAttribute('aria-selected', String(selected));
            button.tabIndex = selected ? 0 : -1;
            el(`accountPanel-${button.dataset.accountTab}`).hidden = !selected;
        });
        el('numberWorkspace').setAttribute('aria-labelledby', `accountTab-${id}`);
        if (changed && save) activateAccountWorkspace();
        // Keep the same list or settings panel visible when comparing numbers.
        selectView(save && ['contacts', 'routing'].includes(previousView) ? previousView : views.get(id) || 'archive');
        const draft = drafts.get(id) || {};
        el('sendRecipient').value = draft.recipient || '';
        el('sendText').value = draft.message || '';
        showResult(draft.result || '', draft.resultTone || '');
        updateDraft();
        ids.forEach(renderAccount);
        renderSender();
    }
    function setupTabs(selector, choose) {
        const buttons = Array.from(document.querySelectorAll(selector));
        buttons.forEach((button, index) => {
            button.addEventListener('click', () => choose(button));
            button.addEventListener('keydown', event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || sending || workspaceMutationCount > 0) return;
                event.preventDefault();
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
                choose(buttons[next]); buttons[next].focus();
            });
        });
    }
    setupTabs('[data-account-tab]', button => selectAccount(button.dataset.accountTab));
    function selectView(view) {
        views.set(active, view);
        renderAllowlistMatch();
        el('connectionControls').hidden = view !== 'routing';
        document.querySelectorAll('[data-workspace-view]').forEach(tab => {
            const selected = tab.dataset.workspaceView === view;
            tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
            el(`workspaceView-${tab.dataset.workspaceView}`).hidden = !selected;
        });
    }
    window.selectWorkspaceView = selectView;
    setupTabs('[data-workspace-view]', button => {
        selectView(button.dataset.workspaceView);
        if (button.dataset.workspaceView === 'archive') loadSavedMessages();
    });
    window.getActiveWhatsAppAccount = () => active;
    window.matchesRoutingPhone = matchesRoutingPhone;
    window.onWorkspaceBusyChanged = renderSender;
    for (const id of ['sendText', 'sendRecipient']) el(id).addEventListener('input', () => { showResult('', ''); updateDraft(); });
    el('senderSummary').innerHTML = '<span id="senderSummaryText"></span><button type="button" id="senderFixButton" hidden></button>';
    el('senderFixButton').addEventListener('click', () => {
        const account = state.get(active);
        if (!fresh()) return window.loadWhatsAppAccounts();
        if (account?.status !== 'connected') return accountAction(active, 'connect');
        return toggleSending(active, true);
    });
    el('refreshAccountsButton').addEventListener('click', () => window.loadWhatsAppAccounts());

    async function api(path, options = {}) {
        const response = await authFetch('/api/baileys/accounts' + path, { ...(!options.method ? { signal: AbortSignal.timeout(10000) } : {}), ...options });
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data.error || 'Request failed'), { code: data.code, retryAfterSeconds: data.retryAfterSeconds });
        return data;
    }
    window.loadWhatsAppAccounts = async () => {
        if (loading || busy.size) return;
        loading = true;
        const version = revision;
        try {
            const data = await api('');
            if (version !== revision) return;
            if (!ids.every(id => data.accounts?.some(account => account.id === id))) throw new Error('Incomplete account status');
            lastFreshAt = Date.now(); refreshFailed = false;
            matchingAllowlists = data.matchingAllowlists || {};
            el('accountsLoadError').hidden = true;
            for (const account of data.accounts) if (ids.includes(account.id)) state.set(account.id, account);
            const currentRevision = state.get(active)?.routingRevision;
            if (loadedRouting && (!matchesRoutingPhone(loadedRouting) ||
                (currentRevision && currentRevision !== loadedRouting.revision && !workspaceMutationCount))) {
                activateAccountWorkspace();
            }
            ids.forEach(renderAccount); renderSender();
            await Promise.all(ids.map(async id => {
                const account = state.get(id);
                if (account.status !== 'waiting_qr' || !account.hasQRCode) return;
                const container = el(`accountQR-${id}`);
                try {
                    const qr = await api(`/${id}/qrcode`);
                    if (version !== revision || state.get(id)?.status !== 'waiting_qr') return;
                    if (qr.available && /^data:image\/png;base64,/.test(qr.base64)) {
                        const image = document.createElement('img'); image.src = qr.base64; image.alt = `QR code for ${labels[id].toLowerCase()}`;
                        const instructions = document.createElement('p'); instructions.textContent = 'On this phone: WhatsApp → Linked Devices → Link a device.';
                        container.replaceChildren(image, instructions); container.hidden = false;
                    }
                } catch {
                    if (version !== revision) return;
                    container.textContent = 'Could not load the QR code. Refresh status or use a pairing code.'; container.hidden = false;
                }
            }));
        } catch (error) {
            if (version !== revision) return;
            refreshFailed = true;
            text('accountsLoadErrorText', `Could not refresh connection status. ${error.message}`);
            el('accountsLoadError').hidden = false;
            ids.forEach(renderAccount);
        } finally { loading = false; renderSender(); }
    };
    async function mutate(id, action) {
        if (sending || busy.has(id) || !fresh()) return;
        const currentSession = session;
        busy.add(id); revision++; renderAccount(id); renderSender();
        try { await action(); }
        catch (error) { if (currentSession === session) showToast(`${labels[id]}: ${error.message}`, 'error'); }
        finally {
            busy.delete(id);
            if (currentSession === session) { renderAccount(id); renderSender(); await window.loadWhatsAppAccounts(); }
        }
    }
    async function toggleSending(id, value) {
        await mutate(id, async () => {
            const currentSession = session;
            const account = await api(`/${id}/settings`, json('PATCH', { sendingEnabled: value }));
            if (currentSession !== session) return;
            state.set(id, account);
            showToast(`${identity(id)}: sending ${value ? 'enabled' : 'paused'}`);
        });
    }
    async function accountAction(id, action) {
        if (action === 'logout' && !confirm(`Unlink ${identity(id)}? Only this number will be disconnected. Pair it again to reconnect.`)) return;
        await mutate(id, async () => {
            const currentSession = session;
            const body = action === 'pairing-code' ? { phone: el(`accountPhone-${id}`).value.replace(/[\s()+-]/g, '') } : {};
            const result = await api(`/${id}/${action}`, json('POST', body));
            if (currentSession !== session) return;
            if (action === 'pairing-code') text(`accountCode-${id}`, result.code);
            showToast(`${identity(id)}: ${action === 'pairing-code' ? 'pairing code ready' : 'connection updated'}`);
        });
    }
    async function requestIdFor(id, to, message) {
        const payload = JSON.stringify([id, to, message]);
        const digest = window.crypto.subtle
            ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))), byte => byte.toString(16).padStart(2, '0')).join('') : null;
        let previous = pendingRequests.get(id);
        if (!previous && digest) { try { previous = JSON.parse(sessionStorage.getItem(`pending-send-${id}`)); } catch {} }
        const signature = digest || payload;
        if (previous?.signature === signature) return previous.requestId;
        const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        const pending = { signature, requestId }; pendingRequests.set(id, pending);
        if (digest) { try { sessionStorage.setItem(`pending-send-${id}`, JSON.stringify(pending)); } catch {} }
        return requestId;
    }
    function showResult(message, tone) {
        text('sendAccountResult', message); el('sendAccountResult').hidden = !message; el('sendAccountResult').dataset.tone = tone;
    }
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (sending || el('sendAccountButton').disabled) return;
        const id = active;
        const account = state.get(id);
        const to = el('sendRecipient').value.replace(/[\s()-]/g, '');
        const message = el('sendText').value;
        if (!/^\+?\d{7,15}$/.test(to)) { showResult('Enter one phone number with its country code, for example +972501234567.', 'error'); el('sendRecipient').focus(); return; }
        if (!message.trim()) { showResult('Write a message before sending.', 'error'); el('sendText').focus(); return; }
        if (!confirm(`Send this message from ${identity(id)} to ${to}?`)) return;
        const currentSession = session;
        sending = true; ids.forEach(renderAccount); renderSender(); showResult('Sending your message…', 'pending');
        try {
            const requestId = await requestIdFor(id, to, message);
            const options = json('POST', { to, message }); options.headers['Idempotency-Key'] = requestId;
            const result = await api(`/${id}/send`, options);
            if (currentSession !== session) return;
            showResult(`${result.replayed ? 'Previously sent' : 'Sent'} from ${labels[id]} (${phone(account)}) to ${to}.`, 'success');
            pendingRequests.delete(id); try { sessionStorage.removeItem(`pending-send-${id}`); } catch {}
            cooldowns.set(id, Date.now() + (account.minSendIntervalMs ?? 10000)); el('sendText').value = '';
        } catch (error) {
            if (currentSession !== session) return;
            if (error.retryAfterSeconds) cooldowns.set(id, Date.now() + error.retryAfterSeconds * 1000);
            showResult(`Could not confirm sending: ${error.message}. Check WhatsApp before retrying.`, 'error');
        } finally { if (currentSession === session) { sending = false; updateDraft(); ids.forEach(renderAccount); renderSender(); } }
    });
    window.resetWhatsAppWorkspace = () => {
        session++; revision++; state.clear(); busy.clear(); drafts.clear(); views.clear(); pendingRequests.clear(); cooldowns.clear();
        lastFreshAt = 0; refreshFailed = false; sending = false; matchingAllowlists = {};
        el('sendRecipient').value = ''; el('sendText').value = ''; showResult('', '');
        ids.forEach(id => { el(`accountPhone-${id}`).value = ''; el(`connectionDetails-${id}`).open = false; });
        selectAccount('primary', false); ids.forEach(renderAccount);
    };
    window.addEventListener('offline', () => { refreshFailed = true; ids.forEach(renderAccount); renderSender(); });
    setInterval(() => { if (lastFreshAt && !fresh()) ids.forEach(renderAccount); renderSender(); }, 1000);
    selectAccount(active, false);
})();
