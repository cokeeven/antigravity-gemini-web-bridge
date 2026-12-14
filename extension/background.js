// Background service worker:
// 1. Fetches generated images using browser session cookies (bypassing page CORS).
// 2. Reports tab/window identity (windowId, chromeTabId) to content.js.
// 3. Compacts bound windows into visible flat tiles (2 columns on right side of screen,
//    NEVER minimized) and restores previous window bounds on demand.

const ALLOWED_IMAGE_HOST_SUFFIXES = [
    "googleusercontent.com",
    "google.com",
    "gstatic.com",
    "oaiusercontent.com",
    "openai.com",
    "chatgpt.com",
    "deepseek.com",
    "claude.ai",
    "anthropic.com"
];

const TILE_WIDTH = 460;
const TILE_HEIGHT = 190;
const TILE_GAP_X = 10;
const TILE_GAP_Y = 10;
const TILE_MARGIN = 12;

// In-memory cache of pre-compact window bounds (content.js also persists them in sessionStorage
// so restore still works even if this MV3 service worker goes idle and restarts).
const savedWindowBounds = new Map();

function isAllowedImageUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== "https:") return false;
        const host = u.hostname.toLowerCase();
        return ALLOWED_IMAGE_HOST_SUFFIXES.some(
            suffix => host === suffix || host.endsWith("." + suffix)
        );
    } catch {
        return false;
    }
}

function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
}

async function getPrimaryWorkArea(fallbackWidth, fallbackHeight) {
    try {
        if (chrome.system && chrome.system.display && chrome.system.display.getInfo) {
            const displays = await chrome.system.display.getInfo();
            const primary = displays.find(d => d.isPrimary) || displays[0];
            if (primary && primary.workArea) {
                return {
                    left: Math.round(primary.workArea.left || 0),
                    top: Math.round(primary.workArea.top || 0),
                    width: Math.round(primary.workArea.width || fallbackWidth || 1920),
                    height: Math.round(primary.workArea.height || fallbackHeight || 1080)
                };
            }
        }
    } catch (e) {}
    return {
        left: 0,
        top: 0,
        width: Math.round(fallbackWidth || 1920),
        height: Math.round(fallbackHeight || 1080)
    };
}

function computeTileRect(slotIndex, workArea) {
    const slot = Math.max(0, Number.isFinite(Number(slotIndex)) ? Math.floor(Number(slotIndex)) : 0);
    const col = slot % 2; // 2 neat columns along the right edge
    const rowsPerCol = Math.max(1, Math.floor((workArea.height - TILE_MARGIN * 2 + TILE_GAP_Y) / (TILE_HEIGHT + TILE_GAP_Y)));
    const row = Math.floor(slot / 2) % rowsPerCol;

    // col 0 = rightmost column, col 1 = column immediately to its left
    const stepX = Math.max(TILE_WIDTH, 500) + TILE_GAP_X;
    const rightEdge = workArea.left + workArea.width - TILE_MARGIN;
    const rawLeft = col === 0
        ? rightEdge - TILE_WIDTH
        : rightEdge - TILE_WIDTH - stepX;
    const left = Math.max(workArea.left + TILE_MARGIN, Math.round(rawLeft));
    const top = Math.round(workArea.top + TILE_MARGIN + row * (TILE_HEIGHT + TILE_GAP_Y));

    return {
        left,
        top,
        width: TILE_WIDTH,
        height: TILE_HEIGHT
    };
}

async function compactAndTileWindow(windowId, slotIndex, fallbackScreen) {
    const current = await chrome.windows.get(windowId);
    let previousBounds = savedWindowBounds.get(windowId) || null;

    // Save original bounds only when not already in compact flat shape
    const alreadyCompact =
        current.state === "normal" &&
        current.width <= 540 &&
        current.height <= 260;

    if (!previousBounds && !alreadyCompact) {
        previousBounds = {
            state: current.state === "maximized" ? "maximized" : "normal",
            left: current.left,
            top: current.top,
            width: current.width,
            height: current.height
        };
        savedWindowBounds.set(windowId, previousBounds);
    }

    const workArea = await getPrimaryWorkArea(fallbackScreen?.width, fallbackScreen?.height);
    const rect = computeTileRect(slotIndex, workArea);

    // IMPORTANT: Never minimize! If currently maximized/fullscreen/minimized,
    // first transition to "normal" in a separate call so Windows applies exact bounds reliably.
    if (current.state !== "normal") {
        await chrome.windows.update(windowId, { state: "normal" });
    }

    let updated = await chrome.windows.update(windowId, {
        state: "normal",
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height
    });

    // If OS minimum window width clamped wider than TILE_WIDTH, keep the window fully on-screen
    const maxRight = workArea.left + workArea.width - TILE_MARGIN;
    if (updated && updated.left + updated.width > maxRight) {
        const clampedLeft = Math.max(workArea.left + TILE_MARGIN, maxRight - updated.width);
        updated = await chrome.windows.update(windowId, { left: clampedLeft });
    }

    return {
        ok: true,
        windowId,
        applied: {
            left: updated.left,
            top: updated.top,
            width: updated.width,
            height: updated.height,
            state: updated.state
        },
        previousBounds
    };
}

async function restoreWindow(windowId, clientSavedBounds) {
    const bounds = savedWindowBounds.get(windowId) || clientSavedBounds || null;
    savedWindowBounds.delete(windowId);

    if (bounds && bounds.state === "maximized") {
        await chrome.windows.update(windowId, { state: "maximized", focused: true });
        return { ok: true, windowId, restoredState: "maximized" };
    }

    const target = {
        state: "normal",
        width: Math.max(800, Number(bounds?.width) || 1100),
        height: Math.max(600, Number(bounds?.height) || 820),
        focused: true
    };
    if (Number.isFinite(Number(bounds?.left))) target.left = Math.round(Number(bounds.left));
    if (Number.isFinite(Number(bounds?.top))) target.top = Math.round(Number(bounds.top));

    await chrome.windows.update(windowId, target);
    return { ok: true, windowId, restoredState: "normal" };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === "GET_TAB_WINDOW_INFO") {
        const tab = sender && sender.tab ? sender.tab : null;
        sendResponse({
            ok: Boolean(tab),
            windowId: tab ? tab.windowId : null,
            chromeTabId: tab ? tab.id : null
        });
        return false;
    }

    if (message.type === "COMPACT_TILE_WINDOW") {
        const windowId = sender && sender.tab ? sender.tab.windowId : null;
        if (windowId == null) {
            sendResponse({ ok: false, error: "Cannot determine windowId for this tab" });
            return false;
        }
        (async () => {
            try {
                const res = await compactAndTileWindow(windowId, message.slotIndex, message.screen);
                sendResponse(res);
            } catch (err) {
                sendResponse({ ok: false, error: (err && err.message) || "Failed to compact/tile window" });
            }
        })();
        return true;
    }

    if (message.type === "RESTORE_WINDOW") {
        const windowId = sender && sender.tab ? sender.tab.windowId : null;
        if (windowId == null) {
            sendResponse({ ok: false, error: "Cannot determine windowId for this tab" });
            return false;
        }
        (async () => {
            try {
                const res = await restoreWindow(windowId, message.previousBounds);
                sendResponse(res);
            } catch (err) {
                sendResponse({ ok: false, error: (err && err.message) || "Failed to restore window" });
            }
        })();
        return true;
    }

    if (message.type === "FETCH_IMAGE_DATA_URL") {
        const url = message.url;
        if (!isAllowedImageUrl(url)) {
            sendResponse({ ok: false, error: "Image URL host not in allowlist" });
            return false;
        }

        (async () => {
            try {
                const resp = await fetch(url, { credentials: "include" });
                if (!resp.ok) {
                    sendResponse({ ok: false, error: `HTTP ${resp.status}` });
                    return;
                }
                const contentType = (resp.headers.get("content-type") || "image/png").split(";")[0].trim();
                if (!contentType.startsWith("image/")) {
                    sendResponse({ ok: false, error: `Unexpected content-type: ${contentType}` });
                    return;
                }
                const buf = await resp.arrayBuffer();
                const base64 = arrayBufferToBase64(buf);
                sendResponse({
                    ok: true,
                    mimeType: contentType,
                    dataUrl: `data:${contentType};base64,${base64}`
                });
            } catch (err) {
                sendResponse({ ok: false, error: (err && err.message) || "Image fetch failed" });
            }
        })();

        return true;
    }

    return false;
});
