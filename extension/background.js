/**
 * background.js — Chrome Extension Service Worker
 * Replaces: utils/context.py (session management) + api/server.py (WebSocket relay)
 *
 * Responsibilities:
 *  1. Maintain a WebSocket connection to the Python backend (FastAPI)
 *  2. Route messages from the side panel/popup to the backend
 *  3. Inject content scripts into the active tab and relay action commands
 *  4. Track the active tab ID as the "session"
 */

const BACKEND_WS_URL = "ws://localhost:8000/ws/voice";
const BACKEND_HTTP_URL = "http://localhost:8000";

let ws = null;
let activeTabId = null;
let conversationHistory = [];

// ─── WebSocket connection management ─────────────────────────────────────────

function connectWebSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    ws = new WebSocket(BACKEND_WS_URL);

    ws.onopen = () => {
        console.log("[BG] WebSocket connected to backend");
        broadcastToUI({ type: "ws_status", connected: true });
        // Send init with tab-based session id
        if (activeTabId) {
            ws.send(JSON.stringify({ type: "init", session_id: String(activeTabId) }));
        }
    };

    ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        console.log("[BG] Backend message:", msg);

        // Forward all backend messages to the side panel / popup
        broadcastToUI(msg);

        // If backend decided an action needs to be executed, dispatch to content script
        if (msg.type === "execute_action" && activeTabId) {
            chrome.tabs.sendMessage(activeTabId, { type: "EXECUTE_ACTION", payload: msg.action });
        }
    };

    ws.onerror = (err) => {
        console.error("[BG] WebSocket error", err);
        broadcastToUI({ type: "ws_status", connected: false, error: "Connection error" });
    };

    ws.onclose = () => {
        console.warn("[BG] WebSocket closed. Reconnecting in 3s...");
        broadcastToUI({ type: "ws_status", connected: false });
        setTimeout(connectWebSocket, 3000);
    };
}

// ─── Broadcast to all extension UI pages (popup, side panel) ─────────────────

function broadcastToUI(message) {
    chrome.runtime.sendMessage(message).catch(() => {
        // Suppress errors when no UI is open
    });
}

// ─── Handle messages from content scripts and UI ─────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // From side panel / popup: user sent audio bytes or text
    if (message.type === "SEND_AUDIO") {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(message.audioBytes); // ArrayBuffer — binary send
            sendResponse({ queued: true });
        } else {
            sendResponse({ error: "WebSocket not connected" });
        }
        return true;
    }

    if (message.type === "SEND_TEXT") {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "text_command", text: message.text, session_id: String(activeTabId) }));
            sendResponse({ queued: true });
        } else {
            sendResponse({ error: "WebSocket not connected" });
        }
        return true;
    }

    // Content script reports action result back
    if (message.type === "ACTION_RESULT") {
        console.log("[BG] Action result from content:", message.result);
        broadcastToUI({ type: "action_result", result: message.result });
    }

    // UI asks for current status
    if (message.type === "GET_STATUS") {
        sendResponse({
            connected: ws?.readyState === WebSocket.OPEN,
            tabId: activeTabId,
        });
        return true;
    }

    // Content script signals DOM action was directly executed (fast path bypass)
    if (message.type === "DOM_ACTION_DONE") {
        broadcastToUI({ type: "result", success: message.success, summary: message.summary, intent: "dom_manipulation" });
    }
});

// ─── Tab tracking ─────────────────────────────────────────────────────────────

chrome.tabs.onActivated.addListener(({ tabId }) => {
    activeTabId = tabId;
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "init", session_id: String(tabId) }));
    }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (tabId === activeTabId && changeInfo.status === "complete") {
        // Re-inject content script on navigation (MV3 content scripts persist but re-signal)
        chrome.scripting.executeScript({
            target: { tabId },
            files: ["content.js"],
        }).catch(() => { }); // Fails gracefully on chrome:// pages
    }
});

// ─── Side panel support ───────────────────────────────────────────────────────

chrome.action.onClicked.addListener((tab) => {
    chrome.sidePanel.open({ tabId: tab.id });
    activeTabId = tab.id;
});

// ─── Startup ──────────────────────────────────────────────────────────────────

chrome.runtime.onStartup.addListener(connectWebSocket);
chrome.runtime.onInstalled.addListener(connectWebSocket);
connectWebSocket();