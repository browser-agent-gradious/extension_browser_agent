"""
Path: api/server.py
FastAPI WebSocket server — Chrome Extension Edition.

MIGRATION NOTES vs Playwright version:

  REMOVED:
    - BrowserContext.create() / launch_persistent_context (no Playwright)
    - /sessions POST endpoint (session is now the Chrome tab ID)
    - asyncio.WindowsProactorEventLoopPolicy (only needed for Playwright on Windows)

  CHANGED (new two-step vision flow):
    When VisionActionAgent.execute() returns needs_screenshot=True:
      1. Server sends {"type": "REQUEST_SCREENSHOT_AND_ELEMENTS"} to extension WS
      2. Extension captures tab screenshot + runs content.js getInteractiveElements()
      3. Extension sends back {"type": "screenshot_data", screenshot_b64, elements}
      4. Server calls agent.execute_from_data() with that payload
      5. If result has execute_in_tab=True, server sends execute_action to extension

  CHANGED (demo multi-step flow):
    When DemoAgent returns demo_steps list:
      Server iterates steps, sends each as execute_action, awaits ACK before next.

  CHANGED (DOM fast-path):
    When DOMManipulationAgent returns execute_in_tab=True:
      Server sends {"type": "execute_action", "js": js} directly to extension.

  KEPT IDENTICAL:
    - Groq audio transcription (whisper-large-v3-turbo)
    - Supervisor graph (handle_voice_command)
    - WebSocket message structure for ack/result/error
    - Session init via {"type": "init", "session_id": tab_id}
    - CORS middleware
"""

from __future__ import annotations

import asyncio
import logging
import os
import json
import io
from contextlib import asynccontextmanager

from dotenv import load_dotenv
load_dotenv()

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from groq import AsyncGroq

from agents.supervisor import handle_voice_command
from utils.context import BrowserContext

logging.basicConfig(level=logging.INFO, format="%(levelname)s | %(name)s | %(message)s")
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Voice Browser Agent (Extension Mode) starting…")
    yield
    logger.info("Server shutting down.")


app = FastAPI(title="Voice Browser Agent", version="2.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ─── WebSocket handler ────────────────────────────────────────────────────────

@app.websocket("/ws/voice")
async def voice_ws(ws: WebSocket):
    await ws.accept()
    logger.info("WebSocket connected (extension)")

    conversation_history: list[dict] = []
    session_state: dict = {"id": None}
    client = AsyncGroq(api_key=os.environ.get("GROQ_API_KEY"))

    # For the two-step vision flow: we need to wait for screenshot data
    # Use an asyncio.Event + shared store
    screenshot_event = asyncio.Event()
    screenshot_store: dict = {}

    async def wait_for_screenshot(timeout: float = 10.0) -> dict | None:
        screenshot_event.clear()
        screenshot_store.clear()
        try:
            await asyncio.wait_for(screenshot_event.wait(), timeout=timeout)
            return screenshot_store.get("data")
        except asyncio.TimeoutError:
            logger.error("Timed out waiting for screenshot from extension")
            return None

    try:
        while True:
            try:
                message = await ws.receive()
            except RuntimeError:
                logger.info("WebSocket dropped by client.")
                break

            msg_type = message.get("type")

            if msg_type == "websocket.disconnect":
                break

            # ── Text messages (init, screenshot_data, action_result) ──────────
            elif "text" in message and message["text"] is not None:
                try:
                    data = json.loads(message["text"])
                except Exception:
                    continue

                if data.get("type") == "init":
                    session_state["id"] = data.get("session_id")
                    BrowserContext.get_or_create(session_state["id"])
                    logger.info(f"Session initialised: tab_id={session_state['id']}")

                elif data.get("type") == "screenshot_data":
                    # Extension responded to REQUEST_SCREENSHOT_AND_ELEMENTS
                    screenshot_store["data"] = data
                    screenshot_event.set()

                elif data.get("type") == "action_result":
                    # Content script confirmed action execution
                    logger.info(f"Action result from tab: {data}")

                elif data.get("type") == "dom_action_done":
                    await ws.send_json({
                        "type": "result",
                        "success": data.get("success", True),
                        "summary": data.get("summary", ""),
                        "intent": "dom_manipulation",
                    })
                
                elif data.get("type") == "text_command":
                    transcript = data.get("text", "")
                    await ws.send_json({"type": "ack", "transcript": transcript})
                    result = await handle_voice_command(
                        transcript=transcript,
                        session_id=session_state["id"],
                        history=conversation_history,
                    )
                    conversation_history = result.get("messages", [])[-20:]
                    action = result.get("action_result", {})
                    await ws.send_json({
                        "type": "result",
                        "success": action.get("success", False),
                        "summary": action.get("summary", ""),
                        "intent": result.get("intent", ""),
                    })

            # ── Binary messages: raw audio from push-to-talk ──────────────────
            elif "bytes" in message and message["bytes"] is not None:
                audio_bytes = message["bytes"]
                logger.info(f"Received audio: {len(audio_bytes)} bytes")

                if not session_state["id"]:
                    await ws.send_json({"type": "error", "detail": "Missing Session ID"})
                    continue

                try:
                    # Transcribe audio (UNCHANGED)
                    audio_file = ("audio.webm", io.BytesIO(audio_bytes), "audio/webm")
                    transcription = await client.audio.transcriptions.create(
                        file=audio_file,
                        model="whisper-large-v3-turbo",
                        language="en",
                        response_format="json",
                        temperature=0.0,
                    )
                    transcript = transcription.text.strip()
                    logger.info(f"🎤 Heard: {transcript}")
                    await ws.send_json({"type": "ack", "transcript": transcript})

                    # Run supervisor (UNCHANGED interface)
                    result = await handle_voice_command(
                        transcript=transcript,
                        session_id=session_state["id"],
                        history=conversation_history,
                    )

                    conversation_history = result.get("messages", [])[-20:]
                    action = result.get("action_result", {})

                    # ── Handle vision two-step flow ───────────────────────────
                    if action.get("needs_screenshot"):
                        await ws.send_json({"type": "REQUEST_SCREENSHOT_AND_ELEMENTS"})
                        screenshot_data = await wait_for_screenshot()
                        if screenshot_data is None:
                            await ws.send_json({"type": "error", "detail": "Screenshot timeout"})
                            continue

                        from agents.vision_agent import VisionActionAgent
                        ctx = BrowserContext.get(session_state["id"])
                        agent = VisionActionAgent(ctx)
                        action = await agent.execute_from_data(
                            transcript=action["transcript"],
                            screenshot_b64=screenshot_data["screenshot_b64"],
                            elements=screenshot_data.get("elements", []),
                        )

                    # ── Dispatch execute_in_tab actions (DOM + Vision) ─────────
                    if action.get("execute_in_tab"):
                        if "action_plan" in action:
                            # Vision: send structured action plan
                            await ws.send_json({
                                "type": "execute_action",
                                "action": action["action_plan"],
                            })
                        elif "js" in action:
                            # DOM: send raw JS for content.js to eval
                            await ws.send_json({
                                "type": "execute_js",
                                "js": action["js"],
                                "label": action.get("label", ""),
                            })

                    # ── Handle demo multi-step flow ───────────────────────────
                    elif "demo_steps" in action:
                        for step in action["demo_steps"]:
                            await ws.send_json({"type": "demo_step", "step": step})
                            if step.get("action") is not None:
                                await asyncio.sleep(step.get("wait_ms", 1000) / 1000)

                        action = {"success": True, "summary": "Demo completed successfully."}

                    # ── Send final result to UI ────────────────────────────────
                    await ws.send_json({
                        "type": "result",
                        "success": action.get("success", False),
                        "summary": action.get("summary", ""),
                        "intent": result.get("intent", ""),
                    })

                except Exception as e:
                    logger.error(f"Agent error: {e}")
                    await ws.send_json({"type": "error", "detail": str(e)})

    except Exception as e:
        logger.error(f"WebSocket fatal error: {e}")


@app.get("/health")
async def health_check():
    return {"status": "ok", "mode": "chrome_extension"}


if __name__ == "__main__":
    config = uvicorn.Config("api.server:app", port=8000, reload=False)
    uvicorn.Server(config).run()
