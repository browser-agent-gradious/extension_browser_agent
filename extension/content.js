/**
 * content.js — Injected into the active user tab
 * Replaces: ALL Playwright page.* methods
 *
 * Maps Playwright APIs → Chrome Extension equivalents:
 *
 *  page.evaluate(js)           → eval(js) / direct DOM access
 *  page.mouse.click(x, y)      → element.click() / MouseEvent dispatch
 *  page.keyboard.type(text)    → document.execCommand / InputEvent dispatch
 *  page.keyboard.press(key)    → KeyboardEvent dispatch
 *  page.goto(url)              → window.location.href = url
 *  page.screenshot()           → html2canvas / chrome.tabs.captureVisibleTab (background)
 *  page.locator(sel).click()   → document.querySelector(sel).click()
 *  page.locator(sel).boundingBox() → el.getBoundingClientRect()
 */

// ─── Guard: only inject once ──────────────────────────────────────────────────
if (window.__voiceAgentInjected) {
    // Already injected — just re-register listener
} else {
    window.__voiceAgentInjected = true;

    // ─── Listen for action commands from background.js ──────────────────────────
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (message.type !== "EXECUTE_ACTION") return;

        const action = message.payload;
        executeAction(action)
            .then((result) => {
                sendResponse({ success: true, result });
                chrome.runtime.sendMessage({ type: "ACTION_RESULT", result });
            })
            .catch((err) => {
                sendResponse({ success: false, error: err.message });
                chrome.runtime.sendMessage({ type: "ACTION_RESULT", result: { success: false, summary: err.message } });
            });

        return true; // keep channel open for async response
    });
}

// ─── Core action executor (mirrors VisionActionAgent._execute_plan) ───────────

async function executeAction(plan) {
    const { action, element_id, x, y, text, key, description } = plan;

    // Resolve element from SOM id if provided
    let resolvedEl = null;
    if (element_id != null) {
        resolvedEl = window.__somElements?.[element_id] || null;
    }

    const coords = resolvedEl
        ? getCenterCoords(resolvedEl)
        : (x != null && y != null ? { x, y } : null);

    // Visual red dot (mirrors Playwright inject_red_dot / visual debugger)
    if (coords) injectRedDot(coords.x, coords.y);

    switch (action) {
        case "click":
            return doClick(resolvedEl, coords);

        case "right_click":
            return doClick(resolvedEl, coords, "right");

        case "hover":
            if (resolvedEl) resolvedEl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            else simulateMouseEvent("mouseover", coords.x, coords.y);
            return { success: true, summary: description };

        case "type":
            await doType(resolvedEl, coords, text);
            return { success: true, summary: `Typed: ${text}` };

        case "press_key":
            dispatchKey(key);
            return { success: true, summary: `Pressed: ${key}` };

        case "navigate":
            const url = text.startsWith("http") ? text : `https://${text}`;
            window.location.href = url;
            return { success: true, summary: `Navigating to ${url}` };

        default:
            return { success: false, summary: `Unknown action: ${action}` };
    }
}

// ─── DOM action helpers ───────────────────────────────────────────────────────

function doClick(el, coords, button = "left") {
    if (el) {
        // Preferred: direct element click (most reliable, works with shadow DOM)
        el.focus?.();
        el.click();
        // Also fire MouseEvent for JS listeners that need it
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, button: button === "right" ? 2 : 0 }));
    } else if (coords) {
        // Fallback: coordinate-based — find element at point and click
        const target = document.elementFromPoint(coords.x, coords.y);
        if (target) {
            target.focus?.();
            target.click();
        } else {
            simulateMouseEvent("click", coords.x, coords.y, button);
        }
    }
    return { success: true, summary: "Clicked" };
}

async function doType(el, coords, text) {
    // Resolve element if not provided
    let target = el;
    if (!target && coords) {
        target = document.elementFromPoint(coords.x, coords.y);
    }
    if (target) {
        target.focus();
        // Select all existing content first
        if (target.select) target.select();
        else document.execCommand("selectAll");

        // Set value directly (works for input/textarea)
        if ("value" in target) {
            target.value = "";
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
                || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
            nativeInputValueSetter?.call(target, text);
            target.dispatchEvent(new Event("input", { bubbles: true }));
            target.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
            // contentEditable
            target.textContent = text;
            target.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
        }
        // Simulate Enter key after typing (mirrors Playwright behavior)
        await sleep(50);
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
        target.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
    }
}

function dispatchKey(key) {
    const el = document.activeElement || document.body;
    ["keydown", "keypress", "keyup"].forEach((type) => {
        el.dispatchEvent(new KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true }));
    });
}

function simulateMouseEvent(type, x, y, button = "left") {
    document.dispatchEvent(new MouseEvent(type, {
        clientX: x, clientY: y, bubbles: true, cancelable: true,
        button: button === "right" ? 2 : 0,
    }));
}

function getCenterCoords(el) {
    const rect = el.getBoundingClientRect();
    return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
    };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ─── Red dot visual indicator (mirrors inject_red_dot in demo_agent.py) ───────

function injectRedDot(x, y) {
    const dot = document.createElement("div");
    dot.style.cssText = [
        "position:fixed",
        `left:${x}px`,
        `top:${y}px`,
        "width:22px",
        "height:22px",
        "background:red",
        "border-radius:50%",
        "border:2px solid white",
        "box-shadow:0 0 12px red",
        "z-index:2147483647",
        "transform:translate(-50%,-50%)",
        "pointer-events:none",
        "transition:opacity 0.5s ease 3.5s",
    ].join(";");
    document.body.appendChild(dot);
    setTimeout(() => dot.remove(), 4000);
}

// ─── SOM (Set-of-Marks) element extraction ────────────────────────────────────
// Mirrors get_interactive_elements() in vision_agent.py

function getInteractiveElements() {
    const SELECTORS = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [tabindex]:not([tabindex="-1"])';
    const elements = Array.from(document.querySelectorAll(SELECTORS));
    const results = [];
    // Store element references for later lookup by id
    window.__somElements = {};
    let idx = 1;

    for (const el of elements) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.top < 0 || rect.bottom > window.innerHeight) continue;
        if (getComputedStyle(el).visibility === "hidden") continue;

        window.__somElements[idx] = el;
        results.push({
            id: idx++,
            tag: el.tagName.toLowerCase(),
            type: el.type || null,
            text: (el.innerText || el.value || el.placeholder || el.ariaLabel || "").trim().slice(0, 80),
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
        });
    }
    return results;
}

// Expose for background/popup to call via chrome.scripting.executeScript
window.__getInteractiveElements = getInteractiveElements;

// ─── DOM fast-path actions (mirrors dom_agent.py JS templates) ───────────────
// These are called directly without going through the backend

window.__domActions = {
    videoPlay: () => { const v = document.querySelector("video"); if (!v) return "NO_VIDEO"; v.play(); return "PLAYING"; },
    videoPause: () => { const v = document.querySelector("video"); if (!v) return "NO_VIDEO"; v.pause(); return "PAUSED"; },
    videoMute: (m) => { const v = document.querySelector("video"); if (!v) return "NO_VIDEO"; v.muted = m; return m ? "MUTED" : "UNMUTED"; },
    videoSeek: (t) => { const v = document.querySelector("video"); if (!v) return "NO_VIDEO"; v.currentTime = t; return "SEEKED_TO_" + t; },
    setVolume: (vol) => { const v = document.querySelector("video, audio"); if (!v) return "NO_MEDIA"; v.volume = Math.min(1, Math.max(0, vol / 100)); return "VOLUME_" + vol; },
    scrollBy: (x, y) => { window.scrollBy({ left: x, top: y, behavior: "smooth" }); return "SCROLLED"; },
    scrollTop: () => { window.scrollTo({ top: 0, behavior: "smooth" }); return "TOP"; },
    scrollBottom: () => { window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }); return "BOTTOM"; },
    back: () => { history.back(); return "BACK"; },
    forward: () => { history.forward(); return "FORWARD"; },
    reload: () => { location.reload(); return "RELOAD"; },
    navigateTo: (url) => { location.href = url; return "NAVIGATING"; },
};