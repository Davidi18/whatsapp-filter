// The selected number is explicit in every data request. Late responses cannot
// render into a different number's tools, and writes lock account switching.
let workspaceVersion = 0;
let workspaceMutationCount = 0;
let loadedWorkspaceId = null;
let loadedRouting = null;
let savedOffset = 0;
let savedRequest = 0;
const workspaceMedia = new Map();
const workspaceObjectUrls = new Set();
const workspaceElement = id => document.getElementById(id);
function selectedWorkspace() {
    const id = window.getActiveWhatsAppAccount?.();
    const tab = document.querySelector('[data-account-tab][aria-selected="true"]');
    return (id === 'primary' || id === 'secondary') && tab?.dataset.accountTab === id ? id : null;
}
function setWorkspaceMutation(delta) {
    workspaceMutationCount = Math.max(0, workspaceMutationCount + delta);
    workspaceElement('workspaceData').disabled = !loadedWorkspaceId || loadedWorkspaceId !== selectedWorkspace() || workspaceMutationCount > 0;
    window.onWorkspaceBusyChanged?.();
}
function resetAccountData() {
    workspaceVersion++; savedRequest++; loadedWorkspaceId = null; loadedRouting = null;
    workspaceElement('workspaceData').disabled = true;
    workspaceElement('workspaceData').hidden = true;
    workspaceElement('separateListButton').hidden = true;
    workspaceElement('savedChatSelect').replaceChildren();
    workspaceElement('savedMessagesList').replaceChildren();
    workspaceElement('savedCountBadge').textContent = '0';
    workspaceElement('savedMessagesStatus').textContent = '';
    workspaceElement('savedMessagesMore').hidden = true;
    workspaceMedia.clear();
    for (const url of workspaceObjectUrls) URL.revokeObjectURL(url);
    workspaceObjectUrls.clear();
    contacts = []; groups = []; typeWebhooks = {}; allEvents = []; waGroups = [];
    availableTypes = { contact: [], group: [] };
    for (const id of ['contactsList', 'groupsList', 'eventsList', 'eventStatsGrid', 'typeWebhooksList', 'alertChannelsList',
        'typeInput', 'groupTypeSelect', 'waGroupsBody', 'contactCount', 'groupCount', 'routingAllowlist', 'typeWebhooksCount', 'alertsSentCount',
        'alertsWebhookEnvUrl', 'alertsWebhookEnvToken', 'alertsWebhookEnvFormat']) workspaceElement(id)?.replaceChildren();
    workspaceElement('alertsWebhookEnvView').classList.add('hidden');
    workspaceElement('alertsWebhookForm').classList.add('hidden');
    workspaceElement('alertsFormatSelect').value = 'generic';
    workspaceElement('importReplaceMode').checked = false;
    workspaceElement('toast').classList.remove('show');
    document.querySelectorAll('.event-modal-overlay.active').forEach(modal => modal.classList.remove('active'));
    for (const id of ['phoneInput', 'nameInput', 'groupIdInput', 'groupNameInput', 'alertsWebhookInput', 'alertsTokenInput', 'webhookUrlInput', 'contactSearchInput', 'groupSearchInput', 'waGroupSearchInput', 'eventSearchInput', 'importFileInput']) {
        const input = workspaceElement(id); if (input) { input.value = ''; delete input.dataset.dirty; input.blur(); }
    }
    for (const id of ['messagesForwarded', 'messagesFiltered', 'totalContacts', 'totalGroups', 'uptime', 'webhookStatus']) workspaceElement(id).textContent = '—';
    if (typeof lastConnStatusForNotify !== 'undefined') lastConnStatusForNotify = null;
    if (typeof currentFilter !== 'undefined') { currentFilter = 'all'; eventSearchTerm = ''; }
    document.querySelectorAll('.filter-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.filter === 'all'));
}
async function activateAccountWorkspace() {
    resetAccountData();
    if (!getAuthToken()) { showLoginScreen(); return; }
    const version = workspaceVersion;
    const accountId = selectedWorkspace();
    workspaceElement('workspaceDataNotice').hidden = false;
    if (!accountId) {
        workspaceElement('workspaceDataNoticeText').textContent = 'Could not verify which number is selected. Reload this page.';
        return;
    }
    document.querySelectorAll('[data-env-setting]').forEach(element => { element.textContent = (accountId === 'secondary' ? 'SECONDARY_ACCOUNT_' : '') + element.dataset.envSetting; });
    workspaceElement('workspaceDataNoticeText').textContent = 'Loading this number’s messages and settings…';
    const ready = await loadConfig();
    if (version !== workspaceVersion) return;
    if (!ready || accountId !== selectedWorkspace()) {
        workspaceElement('workspaceDataNoticeText').textContent = 'Could not load this number’s settings. Retry to continue.';
        return;
    }
    loadedWorkspaceId = accountId;
    workspaceElement('workspaceData').disabled = workspaceMutationCount > 0;
    workspaceElement('workspaceData').hidden = false;
    workspaceElement('workspaceDataNotice').hidden = true;
    // /config already includes the type webhooks. A second request could
    // replace edits made while its response was in flight.
    await Promise.allSettled([loadSystemInfo(), loadRecentEvents(), loadEventStats(), loadAlertsStatus(), loadSavedMessages()]);
}
async function changeForwardingList() {
    if (!loadedRouting || loadedWorkspaceId !== selectedWorkspace() || workspaceMutationCount) return;
    const { revision, phone, hasPrevious } = loadedRouting;
    const label = workspaceElement('activeWorkspaceLabel').textContent;
    const owner = phone ? `${label} (+${phone})` : `${label} (${workspaceElement('activeWorkspacePhone').textContent})`;
    const action = hasPrevious ? 'restore' : 'separate';
    const title = hasPrevious ? 'Restore the previous forwarding list' : 'Start an empty forwarding list';
    const details = `Your current ${contacts.length} contacts, ${groups.length} groups, custom types and saved webhooks will be kept for undo. Environment settings, messages and the other account stay unchanged.`;
    if (!confirm(`${title} for ${owner}?\n\n${details}`)) return;
    try {
        const response = await authFetch('/api/config/list', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, revision })
        });
        if (!response.ok) throw new Error('Could not update this list');
        const refresh = activateAccountWorkspace();
        const version = workspaceVersion;
        await refresh;
        if (version !== workspaceVersion || !loadedWorkspaceId) return;
        showToast(hasPrevious ? 'PREVIOUS LIST RESTORED' : 'SEPARATE LIST READY');
        loadWhatsAppAccounts();
    } catch (error) {
        if (!error.workspaceChanged) showToast('COULD NOT UPDATE LIST. REFRESH AND TRY AGAIN.', 'error');
    }
}

async function loadSavedMessages(silent = false) {
    if (!loadedWorkspaceId || loadedWorkspaceId !== selectedWorkspace()) return;
    const version = workspaceVersion;
    try {
        const responses = await Promise.all([authFetch('/api/messages/phones'), authFetch('/api/messages/stats')]);
        if (responses.some(response => !response.ok)) throw new Error('Could not load saved messages');
        const [data, stats] = await Promise.all(responses.map(response => response.json()));
        if (version !== workspaceVersion) return;
        workspaceElement('savedCountBadge').textContent = stats.totalMessages;
        workspaceElement('savedRetention').textContent = `Stores up to ${stats.maxPerPhone} messages per conversation and ${stats.maxTotal} per number. Older messages are removed when these limits are reached.`;
        const select = workspaceElement('savedChatSelect'), selected = select.value;
        select.replaceChildren();
        const phones = (data.phones || []).sort((a, b) => new Date(b.lastMessage) - new Date(a.lastMessage));
        if (!phones.length) {
            select.add(new Option('No saved conversations yet', ''));
            workspaceElement('savedMessagesList').replaceChildren();
            workspaceElement('savedMessagesStatus').textContent = 'No saved messages for this number. Allow a contact or group, then receive a message.';
            workspaceElement('savedMessagesMore').hidden = true;
            workspaceElement('savedAddContacts').hidden = false;
            return;
        }
        workspaceElement('savedAddContacts').hidden = true;
        for (const chat of phones) {
            const digits = value => String(value || '').replace(/\D/g, '');
            const entry = contacts.find(contact => digits(contact.phone) === chat.phone) || groups.find(group => digits(group.groupId) === chat.phone);
            select.add(new Option(`${entry?.name || chat.phone} · ${chat.messageCount} messages`, chat.phone));
        }
        if (phones.some(chat => chat.phone === selected)) select.value = selected;
        if (!silent || select.value !== selected) await loadSavedConversation();
    } catch (error) {
        if (error.workspaceChanged || version !== workspaceVersion) return;
        workspaceElement('savedMessagesStatus').textContent = 'Could not refresh saved messages. Use Refresh to retry.';
    }
}
async function loadSavedConversation(append = false) {
    const chat = workspaceElement('savedChatSelect').value;
    if (!chat) return;
    const version = workspaceVersion, request = ++savedRequest;
    if (!append) savedOffset = 0;
    workspaceElement('savedMessagesMore').disabled = true;
    workspaceElement('savedMessagesStatus').textContent = 'Loading conversation…';
    try {
        const response = await authFetch(`/api/messages?phone=${encodeURIComponent(chat)}&limit=50&offset=${savedOffset}`);
        if (!response.ok) throw new Error('Could not load conversation');
        const data = await response.json();
        if (version !== workspaceVersion || request !== savedRequest) return;
        const list = workspaceElement('savedMessagesList');
        if (!append) list.replaceChildren();
        for (const message of data.messages) {
            const article = document.createElement('article'); article.className = 'saved-message'; article.dataset.direction = message.fromMe ? 'outgoing' : 'incoming';
            const header = document.createElement('div'); header.className = 'saved-message-meta';
            const direction = document.createElement('strong'); direction.textContent = message.fromMe ? 'SENT' : 'RECEIVED';
            const time = document.createElement('time'); time.dateTime = message.timestamp; time.textContent = new Date(message.timestamp).toLocaleString();
            header.append(direction, time);
            const body = document.createElement('p'); body.dir = 'auto'; body.textContent = message.body;
            article.append(header, body);
            if (message.mediaId) {
                const tag = ['image', 'sticker'].includes(message.type) ? 'img' : ['audio', 'video'].includes(message.type) ? message.type : 'a';
                const media = document.createElement(tag); media.dataset.mediaId = message.mediaId;
                if (tag === 'img') media.alt = 'Saved attachment';
                else if (tag === 'a') { media.textContent = 'Download attachment'; media.download = 'attachment'; }
                else media.controls = true;
                article.append(media);
            }
            list.append(article);
        }
        savedOffset += data.messages.length;
        workspaceElement('savedMessagesStatus').textContent = `${savedOffset} of ${data.total} saved messages · newest first`;
        workspaceElement('savedMessagesMore').hidden = !data.hasMore;
        hydrateWorkspaceMedia(list);
    } catch (error) {
        if (error.workspaceChanged || version !== workspaceVersion || request !== savedRequest) return;
        workspaceElement('savedMessagesStatus').textContent = 'Could not load this conversation. Use Refresh to retry.';
    } finally { if (request === savedRequest) workspaceElement('savedMessagesMore').disabled = false; }
}
async function hydrateWorkspaceMedia(root) {
    const version = workspaceVersion;
    await Promise.allSettled([...root.querySelectorAll('[data-media-id]:not([data-media-loading])')].map(async element => {
        element.dataset.mediaLoading = 'true';
        const id = element.dataset.mediaId;
        try {
            if (!workspaceMedia.has(id)) workspaceMedia.set(id, (async () => {
                const response = await authFetch('/api/media/' + encodeURIComponent(id));
                if (!response.ok) throw new Error('Media unavailable');
                const blob = await response.blob();
                if (version !== workspaceVersion) return null;
                const url = URL.createObjectURL(blob); workspaceObjectUrls.add(url); return url;
            })());
            const url = await workspaceMedia.get(id);
            if (!url || version !== workspaceVersion || !element.isConnected) return;
            if (element.tagName === 'A') element.href = url; else element.src = url;
        } catch (error) {
            if (version === workspaceVersion) { workspaceMedia.delete(id); element.hidden = true; }
        }
    }));
}
workspaceElement('savedChatSelect').addEventListener('change', () => loadSavedConversation());
workspaceElement('savedMessagesMore').addEventListener('click', () => loadSavedConversation(true));
