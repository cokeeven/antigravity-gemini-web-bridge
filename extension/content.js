const PROVIDERS = {
    "gemini.google.com": {
        name: "Gemini",
        newChatUrl: "https://gemini.google.com/app",
        newChatSelectors: [
            '[data-test-id="new-chat-button"] a',
            '[data-test-id="new-chat-button"] button',
            '[data-test-id="new-chat-button"]',
            'a[href="/app"]',
            'button[aria-label*="New chat" i]',
            'button[aria-label*="发起新对话"]',
            'button[aria-label*="新对话"]'
        ],
        input: 'rich-textarea div.ql-editor[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
        sendBtn: 'button.send-button, button[data-test-id="send-button"], button[aria-label*="Send" i], button[aria-label*="发送"], button[aria-label*="提交"], button[aria-label*="Envoyer" i]',
        response: 'model-response',
        fallbackResponse: 'message-content, .model-response-text',
        stopBtn: 'button[aria-label*="Stop" i], button[aria-label*="停止"], button[aria-label*="中断"], button.stop-button'
    },
    "aistudio.google.com": {
        name: "Google AI Studio",
        newChatUrl: "https://aistudio.google.com/prompts/new_chat",
        newChatSelectors: [],
        input: 'textarea.textarea, textarea, div[contenteditable="true"]',
        sendBtn: 'button.run-button, button[aria-label*="Run" i], button[aria-label*="运行"], button[type="submit"]',
        response: '.chat-turn-content, ms-chat-turn, .model-prompt-container',
        stopBtn: 'button.stop-button, button[aria-label*="Stop" i], button[aria-label*="停止"]'
    },
    "claude.ai": {
        name: "Claude",
        newChatUrl: "https://claude.ai/new",
        newChatSelectors: ['a[href="/new"]'],
        input: 'div.ProseMirror[contenteditable="true"], fieldset div[contenteditable="true"]',
        sendBtn: 'button[aria-label*="Send" i], button[aria-label*="发送"], button[aria-label*="Envoyer" i]',
        response: '.font-claude-message, .font-claude-response, [data-testid="chat-message-content"]',
        stopBtn: 'button[aria-label*="Stop" i], button[aria-label*="停止"]'
    },
    "chatgpt.com": {
        name: "ChatGPT",
        newChatUrl: "https://chatgpt.com/",
        newChatSelectors: ['a[href="/"]'],
        input: '#prompt-textarea, div[contenteditable="true"]#prompt-textarea',
        sendBtn: 'button[data-testid="send-button"], button[aria-label*="Send" i], button[aria-label*="发送"]',
        response: 'div[data-message-author-role="assistant"]',
        stopBtn: 'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"]'
    },
    "chat.deepseek.com": {
        name: "DeepSeek",
        newChatUrl: "https://chat.deepseek.com/",
        newChatSelectors: [],
        input: 'textarea#chat-input, textarea',
        sendBtn: 'div[role="button"][aria-disabled="false"], button[type="submit"]',
        response: '.ds-markdown',
        stopBtn: 'button[aria-label*="Stop" i], button[aria-label*="停止"]'
    }
};

const currentHost = Object.keys(PROVIDERS).find(host => window.location.hostname.includes(host));
const provider = PROVIDERS[currentHost] || {
    name: window.location.hostname,
    newChatUrl: window.location.origin + '/',
    newChatSelectors: [],
    input: 'div[contenteditable="true"], textarea',
    sendBtn: 'button[type="submit"], button[aria-label*="Send" i], button[aria-label*="发送"]',
    response: '.markdown, message-content',
    stopBtn: 'button[aria-label*="Stop" i], button[aria-label*="停止"]'
};

const LABEL_STORAGE_KEY = 'agy_bridge_tab_label';
const PROFILE_KEY_STORAGE = 'agy_bridge_profile_key';
const SESSION_AUTO_BIND_KEY = 'agy_bridge_auto_bind';
const SESSION_REBIND_TAB_KEY = 'agy_bridge_rebind_tab_id';
const SESSION_PREV_BOUNDS_KEY = 'agy_bridge_prev_bounds';
const SESSION_COMPACT_STATE_KEY = 'agy_bridge_is_compact';

let ws = null;
let isTabDedicated = false;
let retryTimer = null;
let assignedTabId = '';
let assignedTileSlot = 0;
let currentState = 'standby';
let cachedWindowInfo = { windowId: null, chromeTabId: null };
let isWindowCompact = false;
let lastReportedUrl = window.location.href;
let lastReportedTitle = document.title;

function getOrCreateProfileKey() {
    try {
        let key = localStorage.getItem(PROFILE_KEY_STORAGE);
        if (!key) {
            key = 'p_' + Math.random().toString(36).slice(2, 10);
            localStorage.setItem(PROFILE_KEY_STORAGE, key);
        }
        return key;
    } catch (e) {
        return 'p_default';
    }
}

function getCustomLabel() {
    try {
        return (localStorage.getItem(LABEL_STORAGE_KEY) || '').trim();
    } catch (e) {
        return '';
    }
}

function setCustomLabel(val) {
    try {
        const trimmed = (val || '').trim();
        if (trimmed) localStorage.setItem(LABEL_STORAGE_KEY, trimmed);
        else localStorage.removeItem(LABEL_STORAGE_KEY);
    } catch (e) {}
}

function getSavedPrevBounds() {
    try {
        const raw = sessionStorage.getItem(SESSION_PREV_BOUNDS_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

function setSavedPrevBounds(bounds) {
    try {
        if (bounds) sessionStorage.setItem(SESSION_PREV_BOUNDS_KEY, JSON.stringify(bounds));
    } catch (e) {}
}

function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
        if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
            resolve({ ok: false, error: 'chrome.runtime unavailable' });
            return;
        }
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                if (chrome.runtime.lastError) {
                    resolve({ ok: false, error: chrome.runtime.lastError.message });
                } else {
                    resolve(response || { ok: false, error: 'Empty response' });
                }
            });
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || 'sendMessage failed' });
        }
    });
}

async function fetchWindowInfo() {
    const res = await sendRuntimeMessage({ type: 'GET_TAB_WINDOW_INFO' });
    if (res && res.ok) {
        cachedWindowInfo = {
            windowId: res.windowId ?? null,
            chromeTabId: res.chromeTabId ?? null
        };
    }
    return cachedWindowInfo;
}

async function compactCurrentWindow(slotIndex) {
    const res = await sendRuntimeMessage({
        type: 'COMPACT_TILE_WINDOW',
        slotIndex: Number.isFinite(Number(slotIndex)) ? Number(slotIndex) : assignedTileSlot,
        screen: {
            width: window.screen?.availWidth || 1920,
            height: window.screen?.availHeight || 1080
        }
    });
    if (res && res.ok) {
        if (res.previousBounds) setSavedPrevBounds(res.previousBounds);
        isWindowCompact = true;
        try { sessionStorage.setItem(SESSION_COMPACT_STATE_KEY, '1'); } catch (e) {}
        updateWindowToggleButton();
    }
    return res;
}

async function restoreCurrentWindow() {
    const res = await sendRuntimeMessage({
        type: 'RESTORE_WINDOW',
        previousBounds: getSavedPrevBounds()
    });
    if (res && res.ok) {
        isWindowCompact = false;
        try { sessionStorage.setItem(SESSION_COMPACT_STATE_KEY, '0'); } catch (e) {}
        updateWindowToggleButton();
    }
    return res;
}

async function sendHello(extra = {}) {
    if (!ws || ws.readyState !== 1) return;
    if (cachedWindowInfo.windowId == null) {
        await fetchWindowInfo();
    }
    lastReportedUrl = window.location.href;
    lastReportedTitle = document.title;
    try {
        ws.send(JSON.stringify({
            type: 'hello',
            provider: provider.name,
            url: lastReportedUrl,
            chatKey: window.location.origin + window.location.pathname,
            title: lastReportedTitle,
            label: getCustomLabel(),
            windowId: cachedWindowInfo.windowId,
            chromeTabId: cachedWindowInfo.chromeTabId,
            profileKey: getOrCreateProfileKey(),
            ...extra
        }));
    } catch (e) {}
}

// Compact floating status pill at top-center (fits comfortably in 460px flat windows)
const statusBtn = document.createElement('div');
statusBtn.style.cssText = `
  position: fixed;
  top: 6px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 999999;
  max-width: calc(100vw - 16px);
  padding: 4px 10px;
  border-radius: 18px;
  border: 1px solid #444;
  background: #1e1e1e;
  color: #fff;
  font-family: system-ui, -apple-system, "Microsoft YaHei", sans-serif;
  cursor: pointer;
  box-shadow: 0 3px 12px rgba(0,0,0,0.45);
  transition: all 0.2s ease;
  display: flex;
  align-items: center;
  gap: 6px;
  user-select: none;
  white-space: nowrap;
`;

const statusLabel = document.createElement('div');
statusLabel.style.cssText = `
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.2px;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const miniBtnCss = `
  font-size: 11px;
  opacity: 0.9;
  padding: 1px 5px;
  border-radius: 6px;
  background: rgba(255,255,255,0.14);
  cursor: pointer;
`;

const renameBtn = document.createElement('span');
renameBtn.innerText = '✏️';
renameBtn.title = '给当前账号窗口起别名（如：pro3-1号 / 生图号）';
renameBtn.style.cssText = miniBtnCss;

renameBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const current = getCustomLabel();
    const next = window.prompt('给当前浏览器窗口/账号设置别名（留空则恢复默认编号，例如：pro3-1号、生图号）：', current);
    if (next === null) return;
    setCustomLabel(next);
    updateUI(currentState);
    sendHello();
});

const windowToggleBtn = document.createElement('span');
windowToggleBtn.style.cssText = miniBtnCss;
windowToggleBtn.style.display = 'none';

function updateWindowToggleButton() {
    if (!isTabDedicated) {
        windowToggleBtn.style.display = 'none';
        return;
    }
    windowToggleBtn.style.display = 'inline-block';
    if (isWindowCompact) {
        windowToggleBtn.innerText = '🗖 还原';
        windowToggleBtn.title = '一键还原窗口大小（方便人工操作，保持已绑定状态）';
    } else {
        windowToggleBtn.innerText = '🗕 小窗';
        windowToggleBtn.title = '一键收起并平铺为可见扁平小窗（不最小化）';
    }
}

windowToggleBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (isWindowCompact) {
        await restoreCurrentWindow();
    } else {
        await compactCurrentWindow(assignedTileSlot);
    }
});

statusBtn.appendChild(statusLabel);
statusBtn.appendChild(renameBtn);
statusBtn.appendChild(windowToggleBtn);
updateUI('standby');
document.body.appendChild(statusBtn);

function formatTag() {
    const custom = getCustomLabel();
    if (custom) return `[${custom}] `;
    if (assignedTabId) return `[${assignedTabId}] `;
    return '';
}

function updateUI(state) {
    currentState = state;
    const tag = formatTag();
    if (state === 'standby') {
        statusLabel.innerText = `⚪ ${tag}点击绑定 (${provider.name})`;
        statusBtn.style.background = '#242424';
        statusBtn.style.borderColor = '#555';
    } else if (state === 'connecting') {
        statusLabel.innerText = `🟡 ${tag}连接中 (${provider.name})...`;
        statusBtn.style.background = '#4d3800';
        statusBtn.style.borderColor = '#f5b000';
    } else if (state === 'connected') {
        statusLabel.innerText = `🟢 ${tag}已绑定 (${provider.name})`;
        statusBtn.style.background = '#0d3b1e';
        statusBtn.style.borderColor = '#2ea043';
    } else if (state === 'working') {
        statusLabel.innerText = `🔵 ${tag}执行中 (${provider.name})...`;
        statusBtn.style.background = '#0a2d4d';
        statusBtn.style.borderColor = '#388bfd';
    }
    updateWindowToggleButton();
}

statusBtn.addEventListener('click', () => {
    isTabDedicated = !isTabDedicated;
    if (isTabDedicated) {
        try {
            sessionStorage.setItem(SESSION_AUTO_BIND_KEY, '1');
            sessionStorage.removeItem(SESSION_COMPACT_STATE_KEY);
        } catch (e) {}
        connectBridge();
    } else {
        clearTimeout(retryTimer);
        assignedTabId = '';
        try {
            sessionStorage.removeItem(SESSION_AUTO_BIND_KEY);
            sessionStorage.removeItem(SESSION_REBIND_TAB_KEY);
        } catch (e) {}
        if (ws) ws.close();
        ws = null;
        updateUI('standby');
    }
});

function getResponses() {
    let nodes = Array.from(document.querySelectorAll(provider.response));
    if (provider.response === 'model-response') {
        nodes = nodes.filter(el => !el.parentElement || !el.parentElement.closest('model-response'));
        if (nodes.length === 0 && provider.fallbackResponse) {
            nodes = Array.from(document.querySelectorAll(provider.fallbackResponse));
        }
    }
    return nodes;
}

function isConcreteChatPath(pathname) {
    if (window.location.hostname.includes('gemini.google.com')) {
        return /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/[a-zA-Z0-9_-]{6,}/.test(pathname);
    }
    if (window.location.hostname.includes('chatgpt.com') || window.location.hostname.includes('chat.openai.com')) {
        return /^\/c\/[a-zA-Z0-9_-]+/.test(pathname);
    }
    if (window.location.hostname.includes('claude.ai')) {
        return /^\/chat\/[a-zA-Z0-9_-]+/.test(pathname);
    }
    if (window.location.hostname.includes('deepseek.com')) {
        return /^\/a\/chat\/s\/[a-zA-Z0-9_-]+/.test(pathname);
    }
    return false;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitForInputReady(timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const editor = document.querySelector(provider.input);
        if (editor && editor.offsetParent !== null) {
            return editor;
        }
        await sleep(250);
    }
    return document.querySelector(provider.input) || null;
}

async function performNewChat(targetUrl) {
    const destUrl = targetUrl || provider.newChatUrl || 'https://gemini.google.com/app';

    // Already on a fresh empty chat page with no concrete chat ID?
    if (!isConcreteChatPath(window.location.pathname) && getResponses().length === 0) {
        const editor = await waitForInputReady(8000);
        if (editor) {
            await sendHello();
            return {
                ok: true,
                reloading: false,
                alreadyFresh: true,
                url: window.location.href,
                chatKey: window.location.origin + window.location.pathname
            };
        }
    }

    // Attempt 1: Fast SPA in-page "New chat" click (keeps WebSocket connection alive)
    const selectors = Array.isArray(provider.newChatSelectors) ? provider.newChatSelectors : [];
    for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) {
            try {
                el.click();
                for (let i = 0; i < 16; i++) {
                    await sleep(250);
                    if (!isConcreteChatPath(window.location.pathname) && getResponses().length === 0) {
                        const editor = await waitForInputReady(6000);
                        if (editor) {
                            await sendHello();
                            return {
                                ok: true,
                                reloading: false,
                                url: window.location.href,
                                chatKey: window.location.origin + window.location.pathname
                            };
                        }
                    }
                }
            } catch (e) {}
        }
    }

    // Attempt 2: Hard navigation to destUrl with automatic tab rebind via sessionStorage
    try {
        sessionStorage.setItem(SESSION_AUTO_BIND_KEY, '1');
        if (assignedTabId) sessionStorage.setItem(SESSION_REBIND_TAB_KEY, assignedTabId);
    } catch (e) {}

    return {
        ok: true,
        reloading: true,
        targetUrl: destUrl
    };
}

// Watch SPA URL/title changes while connected so bridge.mjs always knows live conversation URL
setInterval(() => {
    if (!ws || ws.readyState !== 1) return;
    if (window.location.href !== lastReportedUrl || document.title !== lastReportedTitle) {
        sendHello();
    }
}, 1500);

function connectBridge() {
    if (!isTabDedicated) return;
    updateUI('connecting');

    ws = new WebSocket('ws://localhost:4545');

    ws.onopen = async () => {
        updateUI('connected');
        let rebindTabId = '';
        try {
            rebindTabId = sessionStorage.getItem(SESSION_REBIND_TAB_KEY) || '';
            if (rebindTabId) sessionStorage.removeItem(SESSION_REBIND_TAB_KEY);
        } catch (e) {}
        await sendHello(rebindTabId ? { rebindTabId } : {});
    };

    ws.onmessage = async (event) => {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch (e) {
            return;
        }

        if (data.type === 'welcome') {
            assignedTabId = data.tabId || '';
            if (Number.isFinite(Number(data.tileSlot))) {
                assignedTileSlot = Number(data.tileSlot);
            }
            updateUI(currentState === 'working' ? 'working' : 'connected');

            // Auto-compact into a visible flat tiled window unless user explicitly clicked Restore
            let userRestored = false;
            try {
                userRestored = sessionStorage.getItem(SESSION_COMPACT_STATE_KEY) === '0';
            } catch (e) {}
            if (!userRestored) {
                compactCurrentWindow(assignedTileSlot);
            }
            return;
        }

        if (data.type === 'retile') {
            if (Number.isFinite(Number(data.tileSlot))) {
                assignedTileSlot = Number(data.tileSlot);
            }
            compactCurrentWindow(assignedTileSlot);
            return;
        }

        const id = data.id;

        if (data.type === 'replaced') {
            isTabDedicated = false;
            assignedTabId = '';
            clearTimeout(retryTimer);
            updateUI('standby');
            return;
        }

        if (data.type === 'check_session') {
            const existingResponses = getResponses().length;
            ws.send(JSON.stringify({
                id,
                isEmptyChat: existingResponses === 0,
                url: window.location.href,
                title: document.title,
                chatKey: window.location.origin + window.location.pathname
            }));
            return;
        }

        if (data.type === 'wait_ready') {
            const editor = await waitForInputReady(Number(data.timeoutMs) || 15000);
            ws.send(JSON.stringify({
                id,
                ok: Boolean(editor),
                isEmptyChat: getResponses().length === 0,
                url: window.location.href,
                title: document.title,
                chatKey: window.location.origin + window.location.pathname,
                error: editor ? undefined : '等待新对话输入框就绪超时'
            }));
            return;
        }

        if (data.type === 'new_chat') {
            updateUI('working');
            try {
                const navRes = await performNewChat(data.targetUrl);
                ws.send(JSON.stringify({ id, ...navRes }));
                if (navRes.reloading && navRes.targetUrl) {
                    setTimeout(() => {
                        window.location.href = navRes.targetUrl;
                    }, 60);
                } else {
                    updateUI('connected');
                }
            } catch (err) {
                ws.send(JSON.stringify({ id, ok: false, error: (err && err.message) || 'Failed to open new chat' }));
                updateUI('connected');
            }
            return;
        }

        updateUI('working');
        try {
            const result = await askWebProvider(data.prompt, {
                expectImage: Boolean(data.expectImage),
                referenceImages: Array.isArray(data.referenceImages) ? data.referenceImages : []
            });
            ws.send(JSON.stringify({
                id,
                reply: result.reply,
                images: result.images,
                url: window.location.href,
                title: document.title,
                chatKey: window.location.origin + window.location.pathname
            }));
            sendHello();
        } catch (err) {
            ws.send(JSON.stringify({ id, error: (err && err.message) || 'Failed to generate reply' }));
        }
        updateUI('connected');
    };

    ws.onclose = () => {
        assignedTabId = '';
        if (isTabDedicated) {
            updateUI('connecting');
            retryTimer = setTimeout(connectBridge, 2000);
        }
    };

    ws.onerror = () => {
        if (ws) ws.close();
    };
}

// Auto-rebind if this tab was bound before a same-origin navigation (e.g. auto new_chat reload)
try {
    if (sessionStorage.getItem(SESSION_AUTO_BIND_KEY) === '1') {
        isWindowCompact = sessionStorage.getItem(SESSION_COMPACT_STATE_KEY) === '1';
        isTabDedicated = true;
        connectBridge();
    }
} catch (e) {}

function fillInputBox(editor, text) {
    editor.focus();

    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(editor, text);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
        document.execCommand('selectAll', false, null);
        const inserted = document.execCommand('insertText', false, text);
        if (!inserted) {
            editor.innerText = text;
            editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
    }
}

const SEND_LABEL_RE = /send|发送|提交|envoyer|enviar|senden|送信/i;
const STOP_LABEL_RE = /stop|停止|中断/i;

function isButtonReady(btn) {
    return !!btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
}

function findSendButton() {
    const bySelector = document.querySelector(provider.sendBtn);
    if (bySelector) return bySelector;
    return Array.from(document.querySelectorAll('button[aria-label], button[title]'))
        .find(b => {
            const label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '');
            return SEND_LABEL_RE.test(label);
        }) || null;
}

function isStopControlVisible() {
    if (provider.stopBtn) {
        const direct = document.querySelector(provider.stopBtn);
        if (direct && direct.offsetParent !== null) return true;
    }
    return Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'))
        .some(btn => btn.offsetParent !== null && STOP_LABEL_RE.test(btn.getAttribute('aria-label') || ''));
}

function extractCleanResponse(element) {
    if (!element) return "";
    const textRoot = element.querySelector('message-content') || element;
    const clone = textRoot.cloneNode(true);
    const removeSelectors = [
        '.thinking-process',
        '.ds-markdown--thought',
        '[data-testid="thought-content"]',
        '.thought-container',
        '.model-thought',
        'model-thoughts',
        'button',
        'mat-icon',
        '.code-header',
        '.copy-button',
        '.response-footer',
        '.cdk-visually-hidden'
    ];
    for (const sel of removeSelectors) {
        clone.querySelectorAll(sel).forEach(el => el.remove());
    }
    return (clone.innerText || '').trim();
}

function queryAllImagesDeep(root) {
    const results = [];
    if (!root) return results;
    const walker = (node) => {
        if (!node) return;
        if (node.tagName === 'IMG') results.push(node);
        if (node.shadowRoot) walker(node.shadowRoot);
        const children = node.children || [];
        for (let i = 0; i < children.length; i++) {
            walker(children[i]);
        }
    };
    walker(root);
    return results;
}

function inspectResponseImages(responseEl) {
    const imgs = queryAllImagesDeep(responseEl);
    const ready = [];
    let pendingCount = 0;
    const seenSrc = new Set();

    for (const img of imgs) {
        const src = img.currentSrc || img.src || '';
        if (!src || src.startsWith('data:image/svg') || /\.svg(\?|$)/i.test(src)) continue;

        if (!img.complete) {
            pendingCount++;
            continue;
        }
        const w = img.naturalWidth || Math.round(img.getBoundingClientRect().width || 0);
        const h = img.naturalHeight || Math.round(img.getBoundingClientRect().height || 0);
        if (w < 256 || h < 256) continue;
        if (img.closest('.bard-avatar, .user-avatar, [data-test-id="avatar"]')) continue;

        if (!seenSrc.has(src)) {
            seenSrc.add(src);
            ready.push({ img, src, width: w, height: h });
        }
    }

    return { ready, pendingCount };
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('FileReader failed'));
        reader.readAsDataURL(blob);
    });
}

async function captureImageData(entry) {
    const { img, src, width, height } = entry;

    if (src.startsWith('data:image/')) {
        return { src, width, height, dataUrl: src };
    }

    if (src.startsWith('blob:')) {
        try {
            const resp = await fetch(src);
            const blob = await resp.blob();
            const dataUrl = await blobToDataUrl(blob);
            return { src, width, height, dataUrl, mimeType: blob.type || 'image/png' };
        } catch (err) {
            return { src, width, height, error: (err && err.message) || 'blob fetch failed' };
        }
    }

    if (src.startsWith('https://')) {
        const res = await sendRuntimeMessage({ type: 'FETCH_IMAGE_DATA_URL', url: src });
        if (res && res.ok && res.dataUrl) {
            return { src, width, height, dataUrl: res.dataUrl, mimeType: res.mimeType };
        }
    }

    try {
        const resp = await fetch(src, { credentials: 'include' });
        if (resp.ok) {
            const blob = await resp.blob();
            const dataUrl = await blobToDataUrl(blob);
            return { src, width, height, dataUrl, mimeType: blob.type || 'image/png' };
        }
    } catch (e) {}

    try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || width;
        canvas.height = img.naturalHeight || height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const dataUrl = canvas.toDataURL('image/png');
        return { src, width, height, dataUrl, mimeType: 'image/png' };
    } catch (err) {
        return { src, width, height, error: 'Image could not be extracted due to browser CORS policy' };
    }
}

const FILE_UPLOAD_THRESHOLD = 20000;

function isFileAttached(token) {
    return (document.body.innerText || '').includes(token);
}

async function attachAsTxtFile(editor, content, fileName, token) {
    const file = new File([content], fileName, { type: 'text/plain' });
    const dt = new DataTransfer();
    dt.items.add(file);

    const attempts = [
        () => {
            const input = document.querySelector('input[type="file"]');
            if (!input) return;
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
        },
        () => {
            editor.focus();
            editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        },
        () => {
            editor.focus();
            editor.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
    ];

    for (const attempt of attempts) {
        try { attempt(); } catch (e) { continue; }
        for (let i = 0; i < 12; i++) {
            await sleep(250);
            if (isFileAttached(token)) return true;
        }
    }
    return false;
}

function base64ToFile(base64, fileName, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], fileName, { type: mimeType || 'image/png' });
}

function getComposerRoot(editor) {
    return (
        editor.closest('input-area-v2') ||
        editor.closest('input-container') ||
        editor.closest('.input-area-container') ||
        editor.closest('form, fieldset') ||
        editor.closest('.text-input-field') ||
        editor.parentElement?.parentElement?.parentElement ||
        document.body
    );
}

function countComposerAttachments(composer) {
    if (!composer) return 0;
    const previewNodes = composer.querySelectorAll(
        'uploader-file-preview, [class*="file-preview"], [class*="image-preview"], [class*="attachment"], img[src^="blob:"], img[src^="data:image"]'
    );
    return previewNodes.length;
}

function isComposerUploading(composer) {
    if (!composer) return false;
    return Boolean(composer.querySelector('mat-progress-spinner, [role="progressbar"], [aria-busy="true"], .uploading, .loading-spinner'));
}

function findImageFileInput() {
    const allInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const imageInput = allInputs.find(i => /image/i.test(i.getAttribute('accept') || ''));
    if (imageInput) return imageInput;
    const wildcardInput = allInputs.find(i => {
        const acc = (i.getAttribute('accept') || '').trim();
        return !acc || acc === '*/*';
    });
    return wildcardInput || allInputs[0] || null;
}

async function attachReferenceImages(editor, referenceImages) {
    if (!Array.isArray(referenceImages) || referenceImages.length === 0) return { ok: true, count: 0 };

    const dt = new DataTransfer();
    for (const ref of referenceImages) {
        const file = base64ToFile(ref.base64, ref.fileName || 'reference.png', ref.mimeType || 'image/png');
        dt.items.add(file);
    }

    const composer = getComposerRoot(editor);
    const beforeCount = countComposerAttachments(composer);

    const attempts = [
        () => {
            const input = findImageFileInput();
            if (!input) return false;
            input.files = dt.files;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        },
        () => {
            editor.focus();
            editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
            return true;
        },
        () => {
            editor.focus();
            editor.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
            return true;
        }
    ];

    let attached = false;
    for (const attempt of attempts) {
        try {
            const ran = attempt();
            if (!ran) continue;
        } catch (e) {
            continue;
        }
        for (let i = 0; i < 16; i++) {
            await sleep(250);
            if (countComposerAttachments(composer) > beforeCount) {
                attached = true;
                break;
            }
        }
        if (attached) break;
    }

    if (!attached) {
        return { ok: false, error: '未能将参考图附加到输入框（尝试了文件选择、粘贴和拖拽）' };
    }

    for (let i = 0; i < 80; i++) {
        if (!isComposerUploading(composer)) break;
        await sleep(250);
    }
    await sleep(600);
    return { ok: true, count: referenceImages.length };
}

async function askWebProvider(text, options = {}) {
    const expectImage = Boolean(options.expectImage);
    const referenceImages = Array.isArray(options.referenceImages) ? options.referenceImages : [];
    const editor = await waitForInputReady(10000);
    if (!editor) {
        return {
            reply: `Error: 未在 ${provider.name} 页面找到输入框，请刷新页面或新建一个对话。`,
            images: []
        };
    }

    const initialCount = getResponses().length;

    let hasReferenceImages = false;
    if (referenceImages.length > 0) {
        const attachRes = await attachReferenceImages(editor, referenceImages);
        if (!attachRes.ok) {
            return { reply: `Error: ${attachRes.error}`, images: [] };
        }
        hasReferenceImages = true;
    }

    let uploadedAsFile = false;
    if (text.length > FILE_UPLOAD_THRESHOLD) {
        const token = `context_${Math.random().toString(36).slice(2, 6)}`;
        const fileName = `${token}.txt`;
        uploadedAsFile = await attachAsTxtFile(editor, text, fileName, token);
        if (uploadedAsFile) {
            fillInputBox(editor, `请仔细阅读附件（${fileName}）并完成其中的 TASK 任务。`);
        }
    }
    if (!uploadedAsFile) fillInputBox(editor, text);

    const maxPolls = (uploadedAsFile || hasReferenceImages) ? 80 : 8;
    let sendBtn = null;
    for (let i = 0; i < maxPolls; i++) {
        await sleep(250);
        sendBtn = findSendButton();
        if (isButtonReady(sendBtn)) break;
    }

    if (isButtonReady(sendBtn)) {
        sendBtn.click();
    } else {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }

    const latestEl = await new Promise((resolve) => {
        let lastSignature = "";
        let stableCount = 0;
        let seconds = 0;
        let imageGraceCounter = 0;
        const MAX_WAIT_SECONDS = 150;
        const START_WAIT_SECONDS = 40;
        const IMAGE_GRACE_SECONDS = 25;

        const checkInterval = setInterval(() => {
            seconds++;
            const responses = getResponses();

            if (responses.length <= initialCount) {
                if (seconds > START_WAIT_SECONDS) {
                    clearInterval(checkInterval);
                    resolve({ error: `Error: ${provider.name} 在 ${START_WAIT_SECONDS} 秒内未开始生成回复，请检查是否触发限流、登录过期或验证码。` });
                }
                return;
            }

            const currentEl = responses[responses.length - 1];
            const isBusyAttr = currentEl.getAttribute('aria-busy') === 'true' ||
                currentEl.querySelector('[aria-busy="true"]') !== null;
            const isStreaming = isStopControlVisible() || isBusyAttr;

            const textNow = extractCleanResponse(currentEl);
            const imgState = inspectResponseImages(currentEl);
            const hasContent = textNow.length > 0 || imgState.ready.length > 0;
            const signature = `${textNow}||${imgState.ready.map(i => i.src).join('|')}`;

            const waitingForExpectedImage = expectImage && imgState.ready.length === 0 && imageGraceCounter < IMAGE_GRACE_SECONDS;

            if (!isStreaming && imgState.pendingCount === 0 && hasContent && signature === lastSignature) {
                if (waitingForExpectedImage) {
                    imageGraceCounter++;
                } else {
                    stableCount++;
                    const neededStable = imgState.ready.length > 0 ? 3 : 4;
                    if (stableCount >= neededStable) {
                        clearInterval(checkInterval);
                        resolve({ element: currentEl, text: textNow });
                        return;
                    }
                }
            } else {
                lastSignature = signature;
                stableCount = 0;
                if (imgState.ready.length > 0) imageGraceCounter = 0;
            }

            if (seconds >= MAX_WAIT_SECONDS) {
                clearInterval(checkInterval);
                resolve({ element: currentEl, text: textNow || `Error: 等待生成超时（${MAX_WAIT_SECONDS} 秒）。` });
            }
        }, 1000);
    });

    if (latestEl.error) {
        return { reply: latestEl.error, images: [] };
    }

    const finalText = extractCleanResponse(latestEl.element) || latestEl.text || "";
    const finalImgState = inspectResponseImages(latestEl.element);
    const capturedImages = [];
    for (const entry of finalImgState.ready) {
        capturedImages.push(await captureImageData(entry));
    }

    return { reply: finalText, images: capturedImages };
}
