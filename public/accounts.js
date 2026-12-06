(() => {
    const ids = ['primary', 'secondary'];
    const state = new Map();
    const busy = new Set();
    let revision = 0;
    let sending = false;
    let loading = false;
    const cooldowns = new Map();
    const pendingRequests = new Map();
    const cards = document.getElementById('whatsappAccountCards');
    for (const id of ids) {
        const label = id === 'primary' ? 'Primary number' : 'Second number';
        const card = document.createElement('div');
        card.className = 'account-card';
        card.innerHTML = `
            <h3>${label}</h3>
            <div class="account-state" id="accountState-${id}" aria-live="polite">Checking connection…</div>
            <label class="account-switch"><input type="checkbox" role="switch" id="sending-${id}" disabled> Allow app to send from ${label.toLowerCase()}</label>
            <div class="account-controls">
                <button class="btn btn-small" type="button" data-action="connect">CONNECT</button>
                <button class="btn btn-small" type="button" data-action="disconnect">DISCONNECT</button>
                <button class="btn btn-small" type="button" data-action="logout">UNLINK</button>
            </div>
            <div class="account-qr hidden" id="accountQR-${id}"></div>
            <div class="account-pairing hidden" id="accountPairing-${id}">
                <label for="accountPhone-${id}">Or pair using this number (country code, digits only)</label>
                <input class="input-field" type="tel" id="accountPhone-${id}" placeholder="972501234567">
                <button class="btn btn-small" type="button" data-action="pairing-code">GET PAIRING CODE</button>
                <span class="account-code" id="accountCode-${id}"></span>
            </div>`;
        cards.appendChild(card);
        card.querySelector('input[type=checkbox]').addEventListener('change', event => toggleSending(id, event.target.checked));
        card.querySelectorAll('[data-action]').forEach(button => {
            button.disabled = true;
            button.addEventListener('click', () => accountAction(id, button.dataset.action));
        });
        card.dataset.account = id;
    }
    async function api(path, options = {}) {
        const response = await authFetch('/api/baileys/accounts' + path, options);
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data.error || 'Request failed'), { code: data.code, retryAfterSeconds: data.retryAfterSeconds });
        return data;
    }
    const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    function render(account) {
        const id = account.id;
        const card = cards.querySelector(`[data-account="${id}"]`);
        document.getElementById(`accountState-${id}`).textContent = account.enabled
            ? `${account.phoneNumber ? '+' + account.phoneNumber + ' · ' : ''}${account.status.replaceAll('_', ' ')}${account.requiresRepair ? ' · Re-pairing required' : ''}`
            : 'WhatsApp direct connection is not enabled on this server.';
        const checkbox = document.getElementById(`sending-${id}`);
        if (!busy.has(id)) checkbox.checked = account.sendingEnabled;
        checkbox.disabled = busy.has(id) || !account.enabled;
        card.querySelectorAll('[data-action]').forEach(button => {
            button.disabled = busy.has(id) || !account.enabled || (button.dataset.action === 'connect' && ['connected', 'connecting'].includes(account.status));
        });
        const waiting = account.status === 'waiting_qr';
        document.getElementById(`accountPairing-${id}`).classList.toggle('hidden', !waiting);
        if (!waiting) {
            document.getElementById(`accountCode-${id}`).textContent = '';
            document.getElementById(`accountQR-${id}`).replaceChildren();
            document.getElementById(`accountQR-${id}`).classList.add('hidden');
        }
    }
    function renderSender() {
        const account = state.get(document.getElementById('sendAccount').value);
        const ready = account?.enabled && account?.sendingEnabled && account?.status === 'connected';
        const wait = Math.max(0, Math.ceil(((cooldowns.get(account?.id) || 0) - Date.now()) / 1000));
        document.getElementById('sendAccountButton').disabled = !ready || sending || wait > 0 || busy.has(account?.id);
        document.getElementById('sendAccountButton').textContent = sending ? 'SENDING…' : wait ? `WAIT ${wait}s` : 'SEND MESSAGE';
        for (const id of ['sendAccount', 'sendRecipient', 'sendText']) document.getElementById(id).disabled = sending;
        document.getElementById('senderSummary').textContent = account
            ? `${account.label}${account.phoneNumber ? ' (+' + account.phoneNumber + ')' : ''}: ${!account.sendingEnabled ? 'sending is OFF' : account.status !== 'connected' ? 'connect this number before sending' : 'ready to send'}.`
            : 'Sender status unavailable.';
    }
    window.loadWhatsAppAccounts = async () => {
        if (loading || busy.size) return;
        loading = true;
        const version = revision;
        try {
            const data = await api('');
            if (version !== revision) return;
            document.getElementById('accountsLoadError').textContent = '';
            for (const account of data.accounts) {
                if (!ids.includes(account.id)) continue;
                state.set(account.id, account);
                render(account);
                if (account.status === 'waiting_qr' && account.hasQRCode) {
                    const qr = await api(`/${account.id}/qrcode`);
                    if (version !== revision) return;
                    const container = document.getElementById(`accountQR-${account.id}`);
                    if (qr.available && /^data:image\/png;base64,/.test(qr.base64)) {
                        const image = document.createElement('img');
                        image.src = qr.base64;
                        image.alt = `Scan to connect ${account.label.toLowerCase()}`;
                        const instructions = document.createElement('p');
                        instructions.className = 'accounts-help';
                        instructions.textContent = 'On this number’s phone: WhatsApp → Settings → Linked Devices → Link a Device.';
                        container.replaceChildren(image, instructions);
                        container.classList.remove('hidden');
                    }
                }
            }
            renderSender();
        } catch (error) {
            document.getElementById('accountsLoadError').textContent = `Could not refresh WhatsApp numbers: ${error.message}`;
            document.getElementById('sendAccountButton').disabled = true;
        } finally { loading = false; }
    };
    async function mutate(id, action) {
        if (busy.has(id)) return;
        busy.add(id); revision++;
        if (state.has(id)) render(state.get(id));
        renderSender();
        try { await action(); }
        catch (error) { showToast(error.message, 'error'); }
        finally {
            busy.delete(id);
            if (state.has(id)) render(state.get(id));
            renderSender();
            await window.loadWhatsAppAccounts();
        }
    }
    async function toggleSending(id, value) {
        await mutate(id, async () => {
            const account = await api(`/${id}/settings`, json('PATCH', { sendingEnabled: value }));
            state.set(id, account);
            showToast(`${account.label}: sending ${value ? 'ON' : 'OFF'}`);
        });
    }
    async function accountAction(id, action) {
        if (action === 'logout' && !confirm(`Unlink ${state.get(id)?.label || id}? This number will need a new QR scan or pairing code.`)) return;
        await mutate(id, async () => {
            const body = action === 'pairing-code' ? { phone: document.getElementById(`accountPhone-${id}`).value.trim() } : {};
            const result = await api(`/${id}/${action}`, json('POST', body));
            if (action === 'pairing-code') document.getElementById(`accountCode-${id}`).textContent = result.code;
            showToast(action === 'pairing-code' ? 'Enter this code in WhatsApp → Linked Devices → Link with phone number' : 'Account updated');
        });
    }
    document.getElementById('sendAccount').addEventListener('change', renderSender);
    setInterval(renderSender, 1000);
    async function requestIdFor(id, to, message) {
        const payload = JSON.stringify([id, to, message]);
        // Persist only a digest and random request ID, never the message text.
        const digest = window.crypto.subtle
            ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))), byte => byte.toString(16).padStart(2, '0')).join('')
            : null;
        let previous = pendingRequests.get(id);
        if (!previous && digest) {
            try { previous = JSON.parse(sessionStorage.getItem(`pending-send-${id}`)); } catch {}
        }
        const signature = digest || payload;
        if (previous?.signature === signature) return previous.requestId;
        const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        const pending = { signature, requestId };
        pendingRequests.set(id, pending);
        if (digest) {
            try { sessionStorage.setItem(`pending-send-${id}`, JSON.stringify(pending)); } catch {}
        }
        return requestId;
    }
    document.getElementById('accountSendForm').addEventListener('submit', async event => {
        event.preventDefault();
        if (sending || document.getElementById('sendAccountButton').disabled) return;
        const id = document.getElementById('sendAccount').value;
        const account = state.get(id);
        const to = document.getElementById('sendRecipient').value.trim();
        const message = document.getElementById('sendText').value;
        if (!message.trim()) { showToast('Enter a message', 'error'); return; }
        if (!confirm(`Send this message from ${account.label} (+${account.phoneNumber}) to ${to}?`)) return;
        sending = true; renderSender();
        const resultElement = document.getElementById('sendAccountResult');
        resultElement.textContent = 'Sending…';
        try {
            const requestId = await requestIdFor(id, to, message);
            const options = json('POST', { to, message });
            options.headers['Idempotency-Key'] = requestId;
            const result = await api(`/${id}/send`, options);
            resultElement.textContent = `${result.replayed ? 'Previously sent' : 'Sent'} from ${account.label} (+${account.phoneNumber}). Message ID: ${result.messageId}`;
            pendingRequests.delete(id);
            try { sessionStorage.removeItem(`pending-send-${id}`); } catch {}
            cooldowns.set(id, Date.now() + (account.minSendIntervalMs ?? 10000));
            document.getElementById('sendText').value = '';
        } catch (error) {
            if (error.retryAfterSeconds) cooldowns.set(id, Date.now() + error.retryAfterSeconds * 1000);
            resultElement.textContent = `Could not confirm sending: ${error.message}. Check WhatsApp before retrying.`;
        } finally { sending = false; renderSender(); }
    });
})();
