/**
 * sidepanel.js — Chrome Extension Side Panel
 * Supports three recording modes:
 *   1. Click-to-toggle  — click once to start, click again to stop
 *   2. Hold (mousedown/touchstart) — hold to record, release to send
 *   3. Space bar hold   — hold Space to record, release to send
 */
document.addEventListener("DOMContentLoaded", () => {

    const micBtn = document.getElementById("micBtn");
    const statusText = document.getElementById("status");
    const hintText = document.getElementById("hint");
    const transcriptBox = document.getElementById("transcript-box");
    const logsDiv = document.getElementById("logs");
    const statusDot = document.getElementById("status-dot");

    let mediaRecorder = null;
    let audioChunks = [];
    let isRecording = false;
    let isToggled = false;   // true when started by click-toggle (not hold)
    let holdTimer = null;    // distinguishes click vs hold
    const HOLD_THRESHOLD_MS = 200;

    // ── Guard: extension context may be invalidated after reload ──
    if (!chrome?.runtime) {
        addLog("[Error] Extension context lost. Please close and reopen the panel.", "error");
        return;
    }
    
    // ─── WebSocket / backend status ───────────────────────────────────────────────

    chrome.runtime.sendMessage({ type: "GET_STATUS" }, (res) => {
        if (res?.connected) statusDot.classList.add("connected");
    });

    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.type === "ws_status") {
            statusDot.classList.toggle("connected", msg.connected);
            addLog(msg.connected ? "Connected to backend." : "Backend disconnected. Retrying…", "system");
        }
        if (msg.type === "ack") {
            transcriptBox.textContent = `"${msg.transcript}"`;
            transcriptBox.classList.add("active");
            statusText.textContent = "Executing…";
            addLog(`[Heard] "${msg.transcript}"`, "ack");
        }
        if (msg.type === "result") {
            statusText.textContent = "Click or hold to speak";
            transcriptBox.classList.remove("active");
            addLog(`[Action] ${msg.summary}${msg.intent ? " (" + msg.intent + ")" : ""}`, "result");
        }
        if (msg.type === "error") {
            statusText.textContent = "Click or hold to speak";
            transcriptBox.classList.remove("active");
            addLog(`[Error] ${msg.detail}`, "error");
        }
        if (msg.type === "demo_step") {
            addLog(`[Demo] ${msg.step?.message || ""}`, "step");
        }
    });

    // ─── Recording core ───────────────────────────────────────────────────────────

    async function startRecording() {
        if (isRecording) return;
        isRecording = true;

        micBtn.classList.add("recording");
        statusText.textContent = "Listening…";
        transcriptBox.textContent = "Listening…";
        transcriptBox.classList.remove("active");

        // Started recording audio
        console.log("[SP] Starting audio recording...");

        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            audioChunks = [];
            mediaRecorder = new MediaRecorder(stream, { mimeType: "audio/webm" });

            mediaRecorder.ondataavailable = (e) => {
                if (e.data.size > 0) audioChunks.push(e.data);
            };

            mediaRecorder.onstop = async () => {
                stream.getTracks().forEach((t) => t.stop());
                const blob = new Blob(audioChunks, { type: "audio/webm" });

                if (blob.size === 0) {
                    addLog("[Error] Empty audio — nothing recorded.", "error");
                    statusText.textContent = "Click or hold to speak";
                    return;
                }

                addLog(`[System] Sending ${blob.size} bytes…`, "system");
                statusText.textContent = "Transcribing…";

                const arrayBuffer = await blob.arrayBuffer();
                chrome.runtime.sendMessage({ type: "SEND_AUDIO", audioBytes: arrayBuffer }, (res) => {
                    if (res?.error) addLog(`[Error] ${res.error}`, "error");
                });
            };

            mediaRecorder.start();
        } catch (err) {
            isRecording = false;
            isToggled = false;
            micBtn.classList.remove("recording", "toggled");
            statusText.textContent = "Click or hold to speak";
            addLog(`[Error] Mic access denied: ${err.message}`, "error");
        }
    }

    function stopRecording() {
        if (!isRecording) return;
        isRecording = false;
        isToggled = false;

        // Stopping recording audio
        console.log("[SP] Stopping audio recording...");

        micBtn.classList.remove("recording", "toggled");
        statusText.textContent = "Transcribing…";

        if (mediaRecorder && mediaRecorder.state !== "inactive") {
            mediaRecorder.stop();
        }
    }

    // ─── Click-to-toggle vs Hold detection ───────────────────────────────────────
    // Short press (< HOLD_THRESHOLD_MS) → toggle mode
    // Long press (≥ HOLD_THRESHOLD_MS) → push-to-talk mode

    micBtn.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;

        if (isToggled) {
            // Already recording via toggle — stop immediately on any click
            clearTimeout(holdTimer);
            stopRecording();
            return;
        }

        holdTimer = setTimeout(() => {
            // Long press — push-to-talk mode
            holdTimer = null;
            isToggled = false;
            startRecording();
            hintText.textContent = "release to send";
        }, HOLD_THRESHOLD_MS);
    });

    micBtn.addEventListener("mouseup", () => {
        if (holdTimer !== null) {
            // Short press — toggle mode
            clearTimeout(holdTimer);
            holdTimer = null;
            if (!isRecording) {
                isToggled = true;
                micBtn.classList.add("toggled");
                hintText.textContent = "click again to stop";
                startRecording();
            }
        } else if (isRecording && !isToggled) {
            // Released from hold — stop push-to-talk
            hintText.textContent = "click = toggle · hold = push-to-talk · space = push-to-talk";
            stopRecording();
        }
    });

    // Cancel hold if mouse leaves the button during a hold
    micBtn.addEventListener("mouseleave", () => {
        if (holdTimer !== null) {
            clearTimeout(holdTimer);
            holdTimer = null;
        } else if (isRecording && !isToggled) {
            hintText.textContent = "click = toggle · hold = push-to-talk · space = push-to-talk";
            stopRecording();
        }
    });

    // ─── Touch support (mobile / touch screens) ───────────────────────────────────

    micBtn.addEventListener("touchstart", (e) => {
        e.preventDefault();
        if (isToggled) { stopRecording(); return; }

        holdTimer = setTimeout(() => {
            holdTimer = null;
            startRecording();
        }, HOLD_THRESHOLD_MS);
    }, { passive: false });

    micBtn.addEventListener("touchend", (e) => {
        e.preventDefault();
        if (holdTimer !== null) {
            clearTimeout(holdTimer);
            holdTimer = null;
            if (!isRecording) {
                isToggled = true;
                micBtn.classList.add("toggled");
                hintText.textContent = "click again to stop";
                startRecording();
            }
        } else if (isRecording && !isToggled) {
            hintText.textContent = "click = toggle · hold = push-to-talk · space = push-to-talk";
            stopRecording();
        }
    }, { passive: false });

    // ─── Spacebar push-to-talk ────────────────────────────────────────────────────

    let spaceHeld = false;

    document.addEventListener("keydown", (e) => {
        if (e.code !== "Space" || e.repeat) return;
        e.preventDefault();
        if (spaceHeld || isToggled) return;
        spaceHeld = true;
        hintText.textContent = "release Space to send";
        startRecording();
    });

    document.addEventListener("keyup", (e) => {
        if (e.code !== "Space") return;
        e.preventDefault();
        spaceHeld = false;
        if (isRecording && !isToggled) {
            hintText.textContent = "click = toggle · hold = push-to-talk · space = push-to-talk";
            stopRecording();
        }
    });

    // ─── Log helper ───────────────────────────────────────────────────────────────

    function addLog(msg, type = "system") {
        const div = document.createElement("div");
        div.className = `log-${type}`;
        div.textContent = `> ${msg}`;
        logsDiv.appendChild(div);
        logsDiv.scrollTop = logsDiv.scrollHeight;
    }
});

// /**
//  * sidepanel.js
//  * Replaces the index.html push-to-talk UI previously served by FastAPI.
//  * Uses Web Audio API + MediaRecorder — same approach as before,
//  * but sends audio to background.js instead of a WebSocket directly.
//  */

// const micBtn = document.getElementById("mic-btn");
// const transcriptBox = document.getElementById("transcript-box");
// const logDiv = document.getElementById("log");
// const statusDot = document.getElementById("status-dot");

// let mediaRecorder = null;
// let audioChunks = [];
// let isRecording = false;

// // ─── Connection status ────────────────────────────────────────────────────────

// chrome.runtime.sendMessage({ type: "GET_STATUS" }, (res) => {
//     if (res?.connected) statusDot.classList.add("connected");
// });

// chrome.runtime.onMessage.addListener((msg) => {
//     if (msg.type === "ws_status") {
//         statusDot.classList.toggle("connected", msg.connected);
//     }
//     if (msg.type === "ack") {
//         transcriptBox.textContent = `"${msg.transcript}"`;
//     }
//     if (msg.type === "result") {
//         appendLog(msg);
//     }
//     if (msg.type === "error") {
//         appendLog({ success: false, summary: msg.detail, intent: "error" });
//     }
// });

// // ─── Push-to-talk ─────────────────────────────────────────────────────────────

// micBtn.addEventListener("mousedown", startRecording);
// micBtn.addEventListener("touchstart", startRecording, { passive: true });
// micBtn.addEventListener("mouseup", stopRecording);
// micBtn.addEventListener("touchend", stopRecording);

// async function startRecording() {
//     if (isRecording) return;
//     isRecording = true;
//     micBtn.classList.add("active");
//     micBtn.textContent = " Recording…";
//     transcriptBox.textContent = "Listening…";

//     // Started recording audio
//     console.log("[SP] Starting audio recording...");

//     try {
//         const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
//         audioChunks = [];
//         mediaRecorder = new MediaRecorder(stream, { mimeType: "audio/webm" });
//         mediaRecorder.ondataavailable = (e) => audioChunks.push(e.data);
//         mediaRecorder.onstop = sendAudio;
//         mediaRecorder.start();
//     } catch (err) {
//         isRecording = false;
//         micBtn.classList.remove("active");
//         transcriptBox.textContent = `Mic error: ${err.message}`;
//     }
// }

// function stopRecording() {
//     if (!isRecording || !mediaRecorder) return;
//     isRecording = false;
//     micBtn.classList.remove("active");
//     micBtn.textContent = "Hold to Talk";

//     // Stopping recording audio
//     console.log("[SP] Stopping audio recording...");
    
//     mediaRecorder.stop();
//     mediaRecorder.stream.getTracks().forEach((t) => t.stop());
// }

// async function sendAudio() {
//     const blob = new Blob(audioChunks, { type: "audio/webm" });
//     const arrayBuffer = await blob.arrayBuffer();

//     console.log("[SP] Sending audio data to background...", arrayBuffer.byteLength, "bytes");
    
//     chrome.runtime.sendMessage(
//         { type: "SEND_AUDIO", audioBytes: arrayBuffer },
//         (res) => {
//             if (res?.error) transcriptBox.textContent = `Send error: ${res.error}`;
//         }
//     );
// }

// // ─── Log display ──────────────────────────────────────────────────────────────

// function appendLog({ success, summary, intent }) {
//     const entry = document.createElement("div");
//     entry.className = `log-entry ${success ? "success" : "error"}`;
//     entry.innerHTML = `
//     <div class="intent">${intent || (success ? "success" : "error")}</div>
//     <div>${summary}</div>
//   `;
//     logDiv.prepend(entry);
// }
