import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DOWNLOAD_DIR = path.resolve(__dirname, "..", "downloads");
const BRIDGE_VERSION = "2.8.0-custom";

const LOG_FILE = process.env.BRIDGE_LOG_FILE || "";
function log(msg) {
    if (!LOG_FILE) return;
    try {
        fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] [PID ${process.pid}] ${msg}\n`);
    } catch (e) {}
}
log(`Custom Multi-Tab Web AI Bridge ${BRIDGE_VERSION} started`);

// Strictly opt-in / on-demand; NEVER touches ~/.gemini/GEMINI.md.
const SERVER_INSTRUCTIONS = [
    "On-demand multi-tab bridge to the user's logged-in Web AI browser tabs (Gemini, AI Studio, Claude, ChatGPT, or DeepSeek).",
    "Multiple browser windows/profiles can be connected simultaneously and automatically tiled into visible flat windows.",
    "Use `web_ai_status` to list all connected tabs (including `windowId` and `duplicateChat` conflict info), `ask_web_ai` for a single task (supports `imagePaths` and `newChat`), and `ask_web_ai_batch` to dispatch multiple tasks in TRUE parallel across independent windows.",
    "Do NOT force-delegate routine IDE coding tasks unless the user asks."
].join(" ");

const ALLOWED_ORIGINS = new Set([
    "https://gemini.google.com",
    "https://aistudio.google.com",
    "https://claude.ai",
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://chat.deepseek.com"
]);

const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 4545);
const BIND_RETRY_DELAY_MS = 1000;
const BIND_MAX_ATTEMPTS = 10;

let wss = null;
let bindAttempts = 0;
let nextTabSeq = 0;

// Map<tabId, TabSession>
const tabs = new Map();
// Map<oldTabId, { resolve, reject, timer, tileSlot, label }>
const rebindWaiters = new Map();
let heartbeatInterval = null;

function createTabSessionState() {
    return {
        initializedProjects: new Set(),
        sentFileHashes: new Map(),
        lastChatKey: null
    };
}

function resetTabSessionMemory(tab) {
    tab.sessionState.initializedProjects.clear();
    tab.sessionState.sentFileHashes.clear();
}

function normalizeChatKey(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return "";
    try {
        const u = new URL(rawUrl);
        return u.origin + u.pathname.replace(/\/+$/, "");
    } catch {
        return "";
    }
}

function isConcreteChatKey(chatKey) {
    if (!chatKey) return false;
    try {
        const u = new URL(chatKey);
        const h = u.hostname.toLowerCase();
        const p = u.pathname;
        if (h.includes("gemini.google.com")) {
            return /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/[a-zA-Z0-9_-]{6,}/.test(p);
        }
        if (h.includes("chatgpt.com") || h.includes("chat.openai.com")) {
            return /^\/c\/[a-zA-Z0-9_-]+/.test(p);
        }
        if (h.includes("claude.ai")) {
            return /^\/chat\/[a-zA-Z0-9_-]+/.test(p);
        }
        if (h.includes("deepseek.com")) {
            return /^\/a\/chat\/s\/[a-zA-Z0-9_-]+/.test(p);
        }
        return false;
    } catch {
        return false;
    }
}

function defaultNewChatUrlForOrigin(origin) {
    const lower = (origin || "").toLowerCase();
    if (lower.includes("gemini.google.com")) return "https://gemini.google.com/app";
    if (lower.includes("aistudio.google.com")) return "https://aistudio.google.com/prompts/new_chat";
    if (lower.includes("claude.ai")) return "https://claude.ai/new";
    if (lower.includes("chatgpt.com") || lower.includes("chat.openai.com")) return "https://chatgpt.com/";
    if (lower.includes("deepseek.com")) return "https://chat.deepseek.com/";
    return "https://gemini.google.com/app";
}

function windowKeyOf(tab) {
    if (tab.windowId == null) return null;
    return `${tab.profileKey || "default"}:${tab.windowId}`;
}

function allocateTileSlot(preferredSlot = null) {
    const used = new Set();
    for (const tab of tabs.values()) {
        if (tab.ws && tab.ws.readyState === 1 && Number.isInteger(tab.tileSlot)) {
            used.add(tab.tileSlot);
        }
    }
    for (const waiter of rebindWaiters.values()) {
        if (Number.isInteger(waiter.tileSlot)) {
            used.add(waiter.tileSlot);
        }
    }
    if (Number.isInteger(preferredSlot) && preferredSlot >= 0 && !used.has(preferredSlot)) {
        return preferredSlot;
    }
    let slot = 0;
    while (used.has(slot)) slot++;
    return slot;
}

function getLiveTabs() {
    return Array.from(tabs.values()).filter(t => t.ws && t.ws.readyState === 1);
}

function analyzeTabConflicts(liveTabs = getLiveTabs()) {
    const byChatKey = new Map();
    for (const tab of liveTabs) {
        const key = tab.chatKey || normalizeChatKey(tab.url);
        if (!isConcreteChatKey(key)) continue;
        if (!byChatKey.has(key)) byChatKey.set(key, []);
        byChatKey.get(key).push(tab);
    }

    const duplicateInfo = new Map(); // tabId -> { duplicateChat, duplicateRole, chatKey }
    const duplicateChatKeys = [];

    for (const [key, members] of byChatKey.entries()) {
        if (members.length > 1) {
            duplicateChatKeys.push(key);
            members.forEach((member, idx) => {
                duplicateInfo.set(member.tabId, {
                    duplicateChat: true,
                    duplicateRole: idx === 0 ? "primary" : "extra",
                    chatKey: key
                });
            });
        }
    }

    const byWindow = new Map();
    for (const tab of liveTabs) {
        const wk = windowKeyOf(tab);
        if (!wk) continue;
        if (!byWindow.has(wk)) byWindow.set(wk, []);
        byWindow.get(wk).push(tab);
    }

    const sameWindowWarnings = [];
    for (const members of byWindow.values()) {
        if (members.length > 1) {
            sameWindowWarnings.push({
                windowId: members[0].windowId,
                tabIds: members.map(m => m.tabId),
                note: "同一 Chrome 窗口内绑定了多个标签页，后台标签页可能被 Chrome 节流，建议拆成独立可见小窗。"
            });
        }
    }

    return { duplicateInfo, duplicateChatKeys, sameWindowWarnings };
}

function startHeartbeatLoop() {
    if (heartbeatInterval) return;
    heartbeatInterval = setInterval(() => {
        for (const [tabId, tab] of tabs.entries()) {
            const ws = tab.ws;
            if (!ws || ws.readyState !== 1) {
                tabs.delete(tabId);
                continue;
            }
            if (ws.isAlive === false) {
                try { ws.terminate(); } catch (e) {}
                tabs.delete(tabId);
                continue;
            }
            ws.isAlive = false;
            try { ws.ping(); } catch (e) {}
        }
    }, 15000);
    if (heartbeatInterval.unref) heartbeatInterval.unref();
}

function startServer() {
    bindAttempts++;
    wss = new WebSocketServer({
        host: "127.0.0.1",
        port: BRIDGE_PORT,
        maxPayload: 100 * 1024 * 1024,
        verifyClient: (info) => {
            const allowed = ALLOWED_ORIGINS.has(info.origin);
            log(`verifyClient origin: "${info.origin}", allowed: ${allowed}`);
            return allowed;
        }
    });

    wss.on("listening", () => {
        log(`WebSocketServer listening on 127.0.0.1:${BRIDGE_PORT}`);
        startHeartbeatLoop();
    });

    wss.on("connection", handleConnection);

    wss.on("error", (err) => {
        log(`WebSocketServer ERROR: ${err.message}`);
        if (err.code === "EADDRINUSE") {
            try { wss.close(); } catch (e) {}
            if (bindAttempts < BIND_MAX_ATTEMPTS) {
                setTimeout(startServer, BIND_RETRY_DELAY_MS);
                return;
            }
            console.error(`[bridge] Port ${BRIDGE_PORT} is still in use after ${bindAttempts} attempts. Close the other bridge process and retry.`);
            cleanupAndExit(1);
            return;
        }
        console.error("[bridge] WebSocket error:", err.message);
    });
}

function cleanupAndExit(code) {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    for (const waiter of rebindWaiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Bridge shutting down"));
    }
    rebindWaiters.clear();
    for (const tab of tabs.values()) {
        try { tab.ws.close(); } catch (e) {}
    }
    tabs.clear();
    try { if (wss) wss.close(); } catch (e) {}
    process.exit(typeof code === "number" ? code : 0);
}

process.stdin.on("close", cleanupAndExit);
process.stdin.on("end", cleanupAndExit);
process.on("SIGINT", cleanupAndExit);
process.on("SIGTERM", cleanupAndExit);

const PARENT_PID = process.ppid;
const PARENT_CHECK_MS = 5000;

function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === "EPERM";
    }
}

function startParentWatchdog() {
    if (process.env.BRIDGE_NO_WATCHDOG === "1") return;
    if (!(PARENT_PID > 1) || !isProcessAlive(PARENT_PID)) return;
    const timer = setInterval(() => {
        if (!isProcessAlive(PARENT_PID)) {
            log(`Parent PID ${PARENT_PID} exited, shutting down`);
            cleanupAndExit(0);
        }
    }, PARENT_CHECK_MS);
    if (timer.unref) timer.unref();
}

function getHash(content) {
    return crypto.createHash("md5").update(content).digest("hex");
}

function handleConnection(ws, req) {
    const tabId = `tab-${++nextTabSeq}`;
    const origin = req?.headers?.origin || "";
    const tileSlot = allocateTileSlot();
    log(`Browser tab connected: ${tabId} slot=${tileSlot} (${origin})`);

    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });

    const tab = {
        tabId,
        ws,
        origin,
        provider: origin || "Web AI",
        url: "",
        chatKey: "",
        title: "",
        label: "",
        windowId: null,
        chromeTabId: null,
        profileKey: "",
        tileSlot,
        busy: false,
        connectedAt: new Date().toISOString(),
        sessionState: createTabSessionState()
    };
    tabs.set(tabId, tab);

    try {
        ws.send(JSON.stringify({
            type: "welcome",
            tabId,
            index: nextTabSeq,
            tileSlot,
            bridgeVersion: BRIDGE_VERSION
        }));
    } catch (e) {}

    ws.on("message", (data) => {
        try {
            const msg = JSON.parse(data.toString());
            if (msg.type === "hello") {
                if (msg.provider) tab.provider = String(msg.provider);
                if (typeof msg.url === "string") {
                    tab.url = msg.url;
                    tab.chatKey = normalizeChatKey(msg.chatKey || msg.url);
                } else if (typeof msg.chatKey === "string") {
                    tab.chatKey = normalizeChatKey(msg.chatKey);
                }
                if (typeof msg.title === "string") tab.title = msg.title;
                if (typeof msg.label === "string") tab.label = msg.label.trim();
                if (msg.windowId !== undefined && msg.windowId !== null) tab.windowId = msg.windowId;
                if (msg.chromeTabId !== undefined && msg.chromeTabId !== null) tab.chromeTabId = msg.chromeTabId;
                if (typeof msg.profileKey === "string") tab.profileKey = msg.profileKey.trim();

                // Check if this reconnection completes a pending hard new_chat reload
                const rebindId = typeof msg.rebindTabId === "string" ? msg.rebindTabId.trim() : "";
                if (rebindId && rebindWaiters.has(rebindId)) {
                    const waiter = rebindWaiters.get(rebindId);
                    rebindWaiters.delete(rebindId);
                    clearTimeout(waiter.timer);
                    if (Number.isInteger(waiter.tileSlot)) {
                        tab.tileSlot = waiter.tileSlot;
                    }
                    if (!tab.label && waiter.label) {
                        tab.label = waiter.label;
                    }
                    tab.busy = true;
                    waiter.resolve(tab);
                }
            }
        } catch (e) {}
    });

    ws.on("close", () => {
        log(`Browser tab closed: ${tabId}`);
        tabs.delete(tabId);
    });
}

function listConnectedTabs() {
    const liveTabs = getLiveTabs();
    const { duplicateInfo } = analyzeTabConflicts(liveTabs);

    return liveTabs.map(tab => {
        const chatKey = tab.chatKey || normalizeChatKey(tab.url);
        const dup = duplicateInfo.get(tab.tabId);
        return {
            tabId: tab.tabId,
            label: tab.label || tab.tabId,
            windowId: tab.windowId,
            chromeTabId: tab.chromeTabId,
            tileSlot: tab.tileSlot,
            provider: tab.provider,
            busy: tab.busy,
            title: tab.title,
            url: tab.url,
            chatKey,
            duplicateChat: Boolean(dup && dup.duplicateChat),
            duplicateRole: dup ? dup.duplicateRole : null,
            connectedAt: tab.connectedAt
        };
    });
}

function pickBestIdleTab(candidates, liveTabs) {
    const idleCandidates = candidates.filter(t => !t.busy);
    if (idleCandidates.length === 0) return null;

    const busyWindowKeys = new Set(
        liveTabs
            .filter(t => t.busy)
            .map(windowKeyOf)
            .filter(Boolean)
    );
    const { duplicateInfo } = analyzeTabConflicts(liveTabs);

    // Prioritize:
    // 1. Tabs whose Chrome window is NOT already running a busy task (true multi-window spread)
    // 2. Tabs that are NOT duplicate-chat extras (reusable unique chats first)
    const scored = idleCandidates.map((t, idx) => {
        const wk = windowKeyOf(t);
        const sharesBusyWindow = wk ? busyWindowKeys.has(wk) : false;
        const dup = duplicateInfo.get(t.tabId);
        const isExtraDup = Boolean(dup && dup.duplicateRole === "extra");
        const score = (sharesBusyWindow ? 10 : 0) + (isExtraDup ? 2 : 0);
        return { tab: t, score, idx };
    });
    scored.sort((a, b) => a.score - b.score || a.idx - b.idx);
    return scored[0].tab;
}

function selectTargetTab(targetTab) {
    const liveTabs = getLiveTabs();
    if (liveTabs.length === 0) {
        return { error: "当前没有任何已绑定的浏览器标签页。请打开 Gemini / Claude / ChatGPT / DeepSeek 网页，点击页面顶部悬浮按钮变绿后再试。" };
    }

    if (targetTab && String(targetTab).trim()) {
        const needle = String(targetTab).trim().toLowerCase();
        const exactMatches = liveTabs.filter(t =>
            t.tabId.toLowerCase() === needle ||
            (t.label && t.label.toLowerCase() === needle)
        );
        const matches = exactMatches.length > 0 ? exactMatches : liveTabs.filter(t =>
            (t.label && t.label.toLowerCase().includes(needle)) ||
            t.provider.toLowerCase().includes(needle) ||
            t.tabId.toLowerCase().includes(needle)
        );
        if (matches.length === 0) {
            const available = liveTabs.map(t => `${t.tabId}${t.label ? `(${t.label})` : ""} [${t.provider}]`).join(", ");
            return { error: `未找到匹配 "${targetTab}" 的已绑定标签页。当前可用：${available}` };
        }
        const idleMatch = pickBestIdleTab(matches, liveTabs);
        if (!idleMatch) {
            const busyNames = matches.map(t => `${t.label || t.tabId}(${t.tabId})`).join(", ");
            return { error: `匹配 "${targetTab}" 的标签页当前全部忙碌中（${busyNames}），请稍后再试或指定其他空闲标签页。` };
        }
        return { tab: idleMatch };
    }

    const idle = pickBestIdleTab(liveTabs, liveTabs);
    if (!idle) {
        const busyList = liveTabs.map(t => `${t.tabId}${t.label ? `(${t.label})` : ""}`).join(", ");
        return { error: `当前所有已绑定标签页都在忙碌中（${busyList}），请稍后再试。` };
    }
    return { tab: idle };
}

function callBrowserTab(tab, type, payload = {}, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
        const socket = tab.ws;
        if (!socket || socket.readyState !== 1) {
            return reject(new Error(`标签页 ${tab.label || tab.tabId} 未连接或已断开。`));
        }

        const id = crypto.randomUUID();
        let timer = null;

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            socket.off("message", onMessage);
            socket.off("close", onClose);
            socket.off("error", onError);
        };

        const onMessage = (data) => {
            let msg;
            try { msg = JSON.parse(data.toString()); } catch (e) { return; }
            if (msg.type === "hello") return;
            const isOurs = msg.id === id ||
                (msg.id === undefined && (type === "prompt" ? msg.reply !== undefined : msg.chatKey !== undefined));
            if (!isOurs) return;
            cleanup();
            if (msg.error) reject(new Error(msg.error));
            else resolve(msg);
        };

        const onClose = () => {
            cleanup();
            reject(new Error(`标签页 ${tab.label || tab.tabId} 在回复完成前断开了连接。`));
        };

        const onError = (err) => {
            cleanup();
            reject(new Error(`浏览器 WebSocket 异常: ${err.message}`));
        };

        timer = setTimeout(() => {
            cleanup();
            reject(new Error(`请求 '${type}' 超时（${Math.round(timeoutMs / 1000)}秒），请检查标签页 ${tab.label || tab.tabId} 状态。`));
        }, timeoutMs);

        socket.on("message", onMessage);
        socket.once("close", onClose);
        socket.once("error", onError);

        socket.send(JSON.stringify({ id, type, ...payload }));
    });
}

function waitForTabRebind(oldTab, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            rebindWaiters.delete(oldTab.tabId);
            reject(new Error(`标签页 ${oldTab.label || oldTab.tabId} 跳转新对话后在 ${Math.round(timeoutMs / 1000)}s 内未重新连接。`));
        }, timeoutMs);
        rebindWaiters.set(oldTab.tabId, {
            resolve,
            reject,
            timer,
            tileSlot: oldTab.tileSlot,
            label: oldTab.label
        });
    });
}

async function switchTabToNewChat(tab) {
    const targetUrl = defaultNewChatUrlForOrigin(tab.origin || tab.url);
    const navRes = await callBrowserTab(tab, "new_chat", { targetUrl }, 20000);

    if (navRes && navRes.reloading) {
        const reconnectedTab = await waitForTabRebind(tab, 25000);
        const readyRes = await callBrowserTab(reconnectedTab, "wait_ready", { timeoutMs: 15000 }, 20000);
        if (readyRes.url) reconnectedTab.url = readyRes.url;
        if (readyRes.chatKey || readyRes.url) reconnectedTab.chatKey = normalizeChatKey(readyRes.chatKey || readyRes.url);
        if (readyRes.title) reconnectedTab.title = readyRes.title;
        resetTabSessionMemory(reconnectedTab);
        reconnectedTab.sessionState.lastChatKey = reconnectedTab.chatKey;
        return reconnectedTab;
    }

    if (navRes.url) tab.url = navRes.url;
    if (navRes.chatKey || navRes.url) tab.chatKey = normalizeChatKey(navRes.chatKey || navRes.url);
    resetTabSessionMemory(tab);
    tab.sessionState.lastChatKey = tab.chatKey;
    return tab;
}

startServer();
startParentWatchdog();

function discoverSafeRootContext(tab, projectRoot, alreadyIncludedFiles) {
    if (!projectRoot || !fs.existsSync(projectRoot)) return "";

    const normalizedIncluded = new Set(alreadyIncludedFiles.map(f => path.resolve(f)));
    let discoveredContent = "";

    const safeRootFiles = [
        "README.md", "ARCHITECTURE.md", "STATE.md", "ROADMAP.md",
        "REQUIREMENTS.md", "SPEC.md", "TODO.md", "package.json"
    ];

    for (const fileName of safeRootFiles) {
        const fullPath = path.resolve(projectRoot, fileName);
        if (fs.existsSync(fullPath) && !normalizedIncluded.has(fullPath)) {
            try {
                const content = fs.readFileSync(fullPath, "utf8").slice(0, 8000);
                discoveredContent += `\n--- [PROJECT DOC] ${fileName} ---\n${content}\n`;
                normalizedIncluded.add(fullPath);
                tab.sessionState.sentFileHashes.set(fullPath, getHash(content));
            } catch (e) {}
        }
    }

    return discoveredContent;
}

function extensionFromMime(mimeType) {
    const lower = (mimeType || "").toLowerCase();
    if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
    if (lower.includes("webp")) return "webp";
    if (lower.includes("gif")) return "gif";
    return "png";
}

function mimeFromFilePath(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    if (ext === ".gif") return "image/gif";
    if (ext === ".bmp") return "image/bmp";
    return "image/png";
}

function loadReferenceImages(imagePaths, normalizedRoot) {
    if (!Array.isArray(imagePaths) || imagePaths.length === 0) return [];
    const results = [];
    for (const rawPath of imagePaths) {
        if (!rawPath || typeof rawPath !== "string") continue;
        const fullPath = normalizedRoot && !path.isAbsolute(rawPath)
            ? path.resolve(normalizedRoot, rawPath)
            : path.resolve(rawPath);
        if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
            throw new Error(`参考图文件不存在: ${fullPath}`);
        }
        const stat = fs.statSync(fullPath);
        if (stat.size > 25 * 1024 * 1024) {
            throw new Error(`参考图超过 25MB 限制: ${fullPath}`);
        }
        const buf = fs.readFileSync(fullPath);
        results.push({
            fileName: path.basename(fullPath),
            mimeType: mimeFromFilePath(fullPath),
            base64: buf.toString("base64")
        });
    }
    return results;
}

function saveReceivedImages(images, targetDir, tabTag = "tab") {
    if (!Array.isArray(images) || images.length === 0) return { saved: [], unsaved: [] };

    const outDir = path.resolve(targetDir || DEFAULT_DOWNLOAD_DIR);
    fs.mkdirSync(outDir, { recursive: true });

    const safeTag = String(tabTag).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "_").slice(0, 24) || "tab";
    const nowIso = new Date().toISOString();
    const stamp = nowIso.slice(0, 10).replace(/-/g, "") + "_" + nowIso.slice(11, 19).replace(/:/g, "");
    const rand = crypto.randomBytes(2).toString("hex");
    const saved = [];
    const unsaved = [];

    images.forEach((img, idx) => {
        const dataUrl = typeof img?.dataUrl === "string" ? img.dataUrl : "";
        const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (match) {
            const mimeType = match[1];
            const buffer = Buffer.from(match[2], "base64");
            const ext = extensionFromMime(mimeType);
            const fileName = `gemini_${safeTag}_${stamp}_${rand}_${idx + 1}.${ext}`;
            const filePath = path.join(outDir, fileName);
            fs.writeFileSync(filePath, buffer);
            saved.push({
                path: filePath,
                mimeType,
                bytes: buffer.length,
                width: img.width || 0,
                height: img.height || 0
            });
        } else {
            unsaved.push({
                src: img?.src || "",
                error: img?.error || "Could not fetch image data from browser",
                width: img?.width || 0,
                height: img?.height || 0
            });
        }
    });

    return { saved, unsaved };
}

function buildPromptBundle(tab, args) {
    const {
        task = "",
        projectRoot = "",
        conversation_history_and_context = "",
        filePaths = [],
        includeProjectContext = false
    } = args || {};

    const hasFiles = Array.isArray(filePaths) && filePaths.length > 0;
    const hasContext = Boolean(conversation_history_and_context && conversation_history_and_context.trim());
    const normalizedRoot = projectRoot ? path.resolve(projectRoot) : "";
    const isFirstCallForProject = normalizedRoot ? !tab.sessionState.initializedProjects.has(normalizedRoot) : false;

    if (!hasFiles && !hasContext && !includeProjectContext) {
        return { bundle: task.trim(), normalizedRoot };
    }

    let bundle = "";
    if (hasContext) {
        bundle += `=== CONTEXT ===\n${conversation_history_and_context.trim()}\n\n`;
    }

    if (includeProjectContext && normalizedRoot && isFirstCallForProject) {
        const autoContext = discoverSafeRootContext(tab, normalizedRoot, filePaths);
        if (autoContext) {
            bundle += `=== PROJECT DOCS ===\n${autoContext}\n\n`;
        }
        tab.sessionState.initializedProjects.add(normalizedRoot);
    }

    if (hasFiles) {
        let filesSection = "";
        for (const filePath of filePaths) {
            const fullPath = normalizedRoot && !path.isAbsolute(filePath)
                ? path.resolve(normalizedRoot, filePath)
                : path.resolve(filePath);
            if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
                const content = fs.readFileSync(fullPath, "utf8");
                const currentHash = getHash(content);
                const previousHash = tab.sessionState.sentFileHashes.get(fullPath);

                if (previousHash !== currentHash) {
                    filesSection += `\n--- FILE: ${fullPath} ---\n${content}\n`;
                    tab.sessionState.sentFileHashes.set(fullPath, currentHash);
                } else {
                    filesSection += `\n--- FILE: ${fullPath} (UNCHANGED SINCE EARLIER IN THIS CHAT) ---\n`;
                }
            }
        }
        if (filesSection) {
            bundle += `=== FILES ===\n${filesSection}\n`;
        }
    }

    bundle += `=== TASK ===\n${task.trim()}\n`;
    return { bundle, normalizedRoot };
}

function isOldChatRecoverableFailure(msg, expectImage) {
    const replyText = typeof msg?.reply === "string" ? msg.reply.trim() : "";
    const images = Array.isArray(msg?.images) ? msg.images : [];
    if (/^Error:/i.test(replyText)) return true;
    if (expectImage && images.length === 0) return true;
    if (!replyText && images.length === 0) return true;
    return false;
}

// Executes a task on an ALREADY-RESERVED tab (tab.busy === true) and releases busy in finally.
async function runReservedTabTask(initialTab, args) {
    const startedAt = Date.now();
    const {
        imagePaths = [],
        expectImage = false,
        newChat = false,
        saveImagesToDir = ""
    } = args || {};

    let activeTab = initialTab;
    const notes = [];

    try {
        // 1. Inspect current session & refresh live URL/chatKey
        const chatInfo = await callBrowserTab(activeTab, "check_session", {}, 15000);
        if (chatInfo.url) activeTab.url = chatInfo.url;
        const liveChatKey = normalizeChatKey(chatInfo.chatKey || chatInfo.url || activeTab.url);
        if (liveChatKey) activeTab.chatKey = liveChatKey;
        if (chatInfo.title) activeTab.title = chatInfo.title;

        // 2. Decide whether to reuse current chat or switch to a fresh chat
        let switchedToNewChat = false;
        const { duplicateInfo } = analyzeTabConflicts(getLiveTabs());
        const dup = duplicateInfo.get(activeTab.tabId);
        const isExtraDuplicate = Boolean(dup && dup.duplicateRole === "extra");

        if (newChat) {
            activeTab = await switchTabToNewChat(activeTab);
            switchedToNewChat = true;
            notes.push("按参数强制新开对话");
        } else if (isExtraDuplicate) {
            activeTab = await switchTabToNewChat(activeTab);
            switchedToNewChat = true;
            notes.push("检测到同对话URL冲突，已自动切新对话防串图");
        } else {
            if (chatInfo.isEmptyChat || liveChatKey !== activeTab.sessionState.lastChatKey) {
                resetTabSessionMemory(activeTab);
                activeTab.sessionState.lastChatKey = liveChatKey;
            }
        }

        const reusedNonEmptyOldChat = !switchedToNewChat && !chatInfo.isEmptyChat;
        const { bundle, normalizedRoot } = buildPromptBundle(activeTab, args);
        const referenceImages = loadReferenceImages(imagePaths, normalizedRoot);

        // 3. Send prompt; if reusing a non-empty old chat fails or fails to produce an expected image,
        //    automatically switch to a fresh chat and retry once.
        let msg = null;
        let firstAttemptErr = null;
        try {
            msg = await callBrowserTab(
                activeTab,
                "prompt",
                {
                    prompt: bundle,
                    expectImage: Boolean(expectImage),
                    referenceImages
                },
                165000
            );
        } catch (err) {
            firstAttemptErr = err;
        }

        const shouldAutoRecover =
            reusedNonEmptyOldChat &&
            (Boolean(firstAttemptErr) || isOldChatRecoverableFailure(msg, Boolean(expectImage)));

        if (shouldAutoRecover) {
            log(`Auto-recovering ${activeTab.tabId} with new chat after old-chat failure`);
            activeTab = await switchTabToNewChat(activeTab);
            const retryBundle = buildPromptBundle(activeTab, args).bundle;
            msg = await callBrowserTab(
                activeTab,
                "prompt",
                {
                    prompt: retryBundle,
                    expectImage: Boolean(expectImage),
                    referenceImages
                },
                165000
            );
            notes.push("旧对话异常/未出图，已自动切新对话重试");
        } else if (firstAttemptErr) {
            throw firstAttemptErr;
        }

        // Update live URL after prompt completes (e.g. /app -> /app/<newChatId>)
        if (msg.url) activeTab.url = msg.url;
        if (msg.chatKey || msg.url) {
            activeTab.chatKey = normalizeChatKey(msg.chatKey || msg.url);
            activeTab.sessionState.lastChatKey = activeTab.chatKey;
        }
        if (msg.title) activeTab.title = msg.title;

        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const replyText = typeof msg.reply === "string" ? msg.reply.trim() : "";

        const imageOutDir = saveImagesToDir
            ? path.resolve(saveImagesToDir)
            : (normalizedRoot ? path.join(normalizedRoot, "gemini-web-images") : DEFAULT_DOWNLOAD_DIR);
        const { saved, unsaved } = saveReceivedImages(msg.images, imageOutDir, activeTab.label || activeTab.tabId);

        const tabTag = activeTab.label ? `${activeTab.label} (${activeTab.tabId})` : activeTab.tabId;
        const refTag = referenceImages.length > 0 ? ` · 参考图 ${referenceImages.length} 张` : "";
        const noteTag = notes.length > 0 ? ` · ${notes.join("；")}` : "";
        const parts = [`[来源标签页: ${tabTag} · ${activeTab.provider}${refTag}${noteTag} · 耗时 ${elapsedSec}s]`];
        if (replyText) parts.push(replyText);

        if (saved.length > 0) {
            const lines = saved.map(item =>
                `- ${item.path} (${item.width}x${item.height}, ${Math.round(item.bytes / 1024)} KB)`
            );
            parts.push(`---\n已从网页版自动保存 ${saved.length} 张图片到本地：\n${lines.join("\n")}`);
        }

        if (unsaved.length > 0) {
            const lines = unsaved.map(item =>
                `- ${item.src || "(无直链)"} (${item.width}x${item.height}) — ${item.error}`
            );
            parts.push(`---\n检测到 ${unsaved.length} 张图片但未能自动下载，请直接在浏览器标签页点击保存：\n${lines.join("\n")}`);
        }

        if (!replyText && saved.length === 0 && unsaved.length === 0) {
            parts.push("(网页版返回了空内容，请检查浏览器标签页是否触发了限流、登录过期或内容审核拦截。)");
        }

        return { ok: true, text: parts.join("\n\n") };
    } catch (err) {
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        return {
            ok: false,
            text: `Error from Web AI Bridge (${activeTab.label || activeTab.tabId}, ${elapsedSec}s): ${err.message}`
        };
    } finally {
        initialTab.busy = false;
        activeTab.busy = false;
    }
}

const server = new Server({ name: "gemini-web-bridge", version: BRIDGE_VERSION }, {
    capabilities: { tools: {} },
    instructions: SERVER_INSTRUCTIONS
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: "web_ai_status",
            description: "List bridge version and all currently connected Web AI browser tabs (tabId, custom label, windowId, tileSlot, provider, busy state, URL, duplicateChat conflict flags). Supports multiple simultaneous Chrome profiles/windows.",
            inputSchema: {
                type: "object",
                properties: {}
            }
        },
        {
            name: "ask_web_ai",
            description: "Send a single prompt, code/plan review, or image generation request (optionally with local reference images via `imagePaths` and `newChat` override) to a connected Web AI browser tab and return its reply + saved image paths. Reuses unique old chats by default; auto-switches to a new chat if duplicate chat URL is detected or old chat fails.",
            inputSchema: {
                type: "object",
                properties: {
                    task: {
                        type: "string",
                        description: "The prompt, question, review request, or image generation instruction."
                    },
                    targetTab: {
                        type: "string",
                        description: "Optional tabId (e.g. 'tab-1') or custom label (e.g. 'pro3-1号'). If multiple tabs share the same label, picks the best idle one."
                    },
                    projectRoot: {
                        type: "string",
                        description: "Optional workspace root directory."
                    },
                    conversation_history_and_context: {
                        type: "string",
                        description: "Optional background context or delta update."
                    },
                    filePaths: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional explicit list of local text/code file paths to attach to the prompt."
                    },
                    imagePaths: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional list of local reference image paths (PNG/JPG/WebP/GIF) to upload into the Web AI chat input alongside the prompt."
                    },
                    includeProjectContext: {
                        type: "boolean",
                        description: "Optional (default false). If true, includes safe root docs on first call."
                    },
                    expectImage: {
                        type: "boolean",
                        description: "Optional (default false). Set true when generating images."
                    },
                    newChat: {
                        type: "boolean",
                        description: "Optional (default false). Set true to force opening a fresh chat before sending."
                    },
                    saveImagesToDir: {
                        type: "string",
                        description: "Optional directory path to save generated images."
                    }
                },
                required: ["task"]
            }
        },
        {
            name: "ask_web_ai_batch",
            description: "TRUE PARALLEL batch execution: dispatches multiple prompts (with optional `imagePaths` and `newChat` per task) simultaneously across independent connected Web AI browser windows in ONE tool call, auto-deduplicating duplicate chat URLs so concurrent tasks never collide.",
            inputSchema: {
                type: "object",
                properties: {
                    tasks: {
                        type: "array",
                        description: "Array of tasks to run concurrently across idle bound windows.",
                        items: {
                            type: "object",
                            properties: {
                                task: { type: "string", description: "Prompt to send." },
                                targetTab: { type: "string", description: "Optional tabId or label. Omit to auto-assign distinct idle windows." },
                                imagePaths: { type: "array", items: { type: "string" }, description: "Optional local reference image paths for this task." },
                                filePaths: { type: "array", items: { type: "string" }, description: "Optional local text/code file paths." },
                                expectImage: { type: "boolean", description: "Optional override for expectImage." },
                                newChat: { type: "boolean", description: "Optional override for newChat (default false)." },
                                saveImagesToDir: { type: "string", description: "Optional override for saveImagesToDir." }
                            },
                            required: ["task"]
                        }
                    },
                    projectRoot: {
                        type: "string",
                        description: "Default workspace root directory for all tasks."
                    },
                    saveImagesToDir: {
                        type: "string",
                        description: "Default output directory for saved images."
                    },
                    expectImage: {
                        type: "boolean",
                        description: "Default expectImage flag for all tasks (default false)."
                    },
                    newChat: {
                        type: "boolean",
                        description: "Default newChat flag for all tasks (default false)."
                    }
                },
                required: ["tasks"]
            }
        }
    ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;

    if (toolName === "web_ai_status") {
        const liveTabs = getLiveTabs();
        const connectedTabs = listConnectedTabs();
        const { duplicateChatKeys, sameWindowWarnings } = analyzeTabConflicts(liveTabs);
        const payload = {
            bridgeVersion: BRIDGE_VERSION,
            connected: connectedTabs.length > 0,
            connectedCount: connectedTabs.length,
            port: BRIDGE_PORT,
            hasDuplicateChats: duplicateChatKeys.length > 0,
            duplicateChatKeys,
            sameWindowWarnings,
            tabs: connectedTabs,
            hint: connectedTabs.length > 0
                ? (duplicateChatKeys.length > 0
                    ? "检测到部分窗口共用同一个对话 URL（duplicateChat: true），下次派发时多余窗口会自动切新对话防串图。"
                    : "所有已绑定窗口对话独立，支持 ask_web_ai_batch 真并发与 imagePaths 本地参考图。")
                : "未连接。请在 Chrome 中打开 Gemini/Claude/ChatGPT/DeepSeek 网页，点击顶部悬浮按钮变绿（会自动缩成可见扁平小窗并两列平铺）。"
        };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    }

    if (toolName === "ask_web_ai") {
        const args = request.params.arguments || {};
        if (!args.task || !String(args.task).trim()) {
            return { isError: true, content: [{ type: "text", text: "Error: `task` must be a non-empty string." }] };
        }
        const picked = selectTargetTab(args.targetTab);
        if (picked.error) {
            return { isError: true, content: [{ type: "text", text: picked.error }] };
        }
        picked.tab.busy = true;
        const res = await runReservedTabTask(picked.tab, args);
        return { isError: !res.ok, content: [{ type: "text", text: res.text }] };
    }

    if (toolName === "ask_web_ai_batch") {
        const args = request.params.arguments || {};
        const items = Array.isArray(args.tasks) ? args.tasks : [];
        if (items.length === 0) {
            return { isError: true, content: [{ type: "text", text: "Error: `tasks` must be a non-empty array." }] };
        }

        const batchStartedAt = Date.now();
        // Synchronously reserve one distinct idle tab per task BEFORE launching async work,
        // prioritizing separate Chrome windows (different windowId) for maximum true concurrency.
        const jobs = items.map((item, idx) => {
            if (!item || !item.task || !String(item.task).trim()) {
                return Promise.resolve({
                    index: idx + 1,
                    ok: false,
                    text: `Error: 第 ${idx + 1} 个任务的 task 为空。`
                });
            }
            const picked = selectTargetTab(item.targetTab);
            if (picked.error) {
                return Promise.resolve({
                    index: idx + 1,
                    ok: false,
                    text: `Error (任务 #${idx + 1}): ${picked.error}`
                });
            }
            picked.tab.busy = true;
            const mergedArgs = {
                projectRoot: args.projectRoot || "",
                saveImagesToDir: item.saveImagesToDir || args.saveImagesToDir || "",
                expectImage: item.expectImage !== undefined ? Boolean(item.expectImage) : Boolean(args.expectImage),
                newChat: item.newChat !== undefined ? Boolean(item.newChat) : Boolean(args.newChat),
                ...item
            };
            return runReservedTabTask(picked.tab, mergedArgs).then(res => ({
                index: idx + 1,
                ok: res.ok,
                text: res.text
            }));
        });

        const settled = await Promise.all(jobs);
        const totalSec = ((Date.now() - batchStartedAt) / 1000).toFixed(1);
        const okCount = settled.filter(r => r.ok).length;
        const summaryHeader = `=== 并发批处理完成：${okCount}/${settled.length} 成功 · 总耗时 ${totalSec}s ===`;
        const body = settled.map(r => `### 任务 #${r.index}\n${r.text}`).join("\n\n");
        return {
            isError: okCount === 0,
            content: [{ type: "text", text: `${summaryHeader}\n\n${body}` }]
        };
    }

    return { isError: true, content: [{ type: "text", text: `Unknown tool: ${toolName}` }] };
});

const transport = new StdioServerTransport();
transport.onclose = cleanupAndExit;
await server.connect(transport);
