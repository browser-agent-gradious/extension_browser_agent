"""
Path: agents/vision_agent.py
Vision & Action Agent — Slow Path (Chrome Extension Edition).

MIGRATION NOTES vs Playwright version:

  REMOVED (Playwright-specific):
    - `from playwright.async_api import Page`
    - `await self.context.page.screenshot(...)` 
    - `await self.context.page.evaluate(...)` for element extraction
    - `await page.mouse.click(x, y)` / `page.keyboard.type()` etc.

  REPLACED WITH (Chrome Extension approach):
    - Screenshot: `chrome.tabs.captureVisibleTab()` called from background.js,
      sent to backend via WebSocket as base64 JPEG.
    - Element extraction: content.js `window.__getInteractiveElements()` called
      via `chrome.scripting.executeScript()` from background.js, result sent back.
    - Actions: backend returns `execute_action` JSON → background.js → content.js.

  KEPT IDENTICAL:
    - All VLM (Groq) logic, annotate_screenshot(), _call_vlm(), _SYSTEM_PROMPT
    - All action parsing logic
    - `execute_in_tab` flag pattern (same as dom_agent)

  NEW FLOW:
    server.py websocket handler detects vision intent →
    sends {"type": "REQUEST_SCREENSHOT_AND_ELEMENTS"} to extension →
    extension responds with {"type": "screenshot_data", screenshot_b64, elements} →
    server routes to VisionActionAgent.execute_from_data(screenshot_b64, elements, transcript) →
    VisionActionAgent calls VLM → returns action plan →
    server sends {"type": "execute_action", action: plan} to extension →
    content.js executes action on the real tab.
"""

from __future__ import annotations
import asyncio
import base64
import json
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any

from PIL import Image, ImageDraw
import io

import groq
from utils.context import BrowserContext

logger = logging.getLogger(__name__)

_VLM_CLIENT = groq.Groq()

_SYSTEM_PROMPT = """You are a browser-control assistant.
You receive:
1. An annotated screenshot with numbered orange boxes on every interactive element.
2. A text list of those elements with their labels and descriptions.
3. A natural-language command from the user.

Your job: identify which element to interact with and respond with a single JSON object only.

Schema:
{
"action": "click" | "type" | "hover" | "right_click" | "press_key" | "navigate",
"element_id": <int>,
"text": "<string>",
"key": "<string>",
"description": "<string>"
}

RULES:
- ALWAYS prefer element_id over guessing coordinates.
- Only omit element_id for press_key or navigate actions.
- If no element matches, choose the closest one and explain in description.
- Never refuse — always output valid JSON.
"""


def annotate_screenshot(screenshot_bytes: bytes, elements: list[dict]) -> str:
    """Draw numbered boxes on screenshot. Returns base64 string. UNCHANGED."""
    img = Image.open(io.BytesIO(screenshot_bytes)).convert("RGB")
    draw = ImageDraw.Draw(img)

    for el in elements:
        x, y, w, h = el["x"], el["y"], el["width"], el["height"]
        x1, y1 = x - w // 2, y - h // 2
        x2, y2 = x + w // 2, y + h // 2
        draw.rectangle([x1, y1, x2, y2], outline=(255, 80, 0), width=2)
        label = str(el["id"])
        draw.rectangle([x1, y1 - 16, x1 + len(label) * 8 + 4, y1], fill=(255, 80, 0))
        draw.text((x1 + 2, y1 - 15), label, fill=(255, 255, 255))

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    return base64.b64encode(buf.getvalue()).decode("utf-8")


@dataclass
class VisionActionAgent:
    context: BrowserContext
    _client: groq.Groq = field(default_factory=lambda: _VLM_CLIENT)

    def _call_vlm(self, transcript: str, screenshot_b64: str, elements_list: str) -> dict | None:
        """UNCHANGED from Playwright version."""
        models_to_try = [
            "meta-llama/llama-4-scout-17b-16e-instruct",
            "llama-3.3-70b-versatile",
        ]
        for model in models_to_try:
            try:
                messages = [{
                    "role": "system",
                    "content": _SYSTEM_PROMPT + (f"\n\nElement List:\n{elements_list}" if elements_list else "\n\nNo interactive elements detected.")
                }]
                if "llama-4" in model:
                    messages.append({"role": "user", "content": [
                        {"type": "text", "text": f"Command: {transcript}"},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{screenshot_b64}"}}
                    ]})
                else:
                    messages.append({"role": "user", "content": f"Command: {transcript}. Guess best action."})

                chat_completion = self._client.chat.completions.create(
                    model=model, messages=messages, max_tokens=512, temperature=0.1)
                raw = chat_completion.choices[0].message.content.strip()
                raw = re.sub(r"^```(?:json)?\n?", "", raw)
                raw = re.sub(r"\n?```$", "", raw)
                parsed = json.loads(raw)
                if "action" not in parsed:
                    raise ValueError("Invalid response structure")
                return parsed
            except Exception as exc:
                logger.warning(f"Model {model} failed: {exc}")
        return None

    async def execute(self, transcript: str) -> dict[str, Any]:
        """
        CHANGED: No longer calls page.screenshot() or page.evaluate().
        
        Instead returns a special response telling server.py to:
        1. Request screenshot + elements from the extension
        2. Then call execute_from_data() with the results
        """
        return {
            "success": True,
            "needs_screenshot": True,   # ← server.py will handle this two-step flow
            "transcript": transcript,
            "summary": "Requesting screenshot from tab…",
        }

    async def execute_from_data(
        self,
        transcript: str,
        screenshot_b64: str,
        elements: list[dict],
    ) -> dict[str, Any]:
        """
        Called by server.py once the extension has sent back screenshot + elements.
        Contains all VLM + action dispatch logic (was previously inline in execute()).
        """
        t0 = time.perf_counter()

        # Annotate screenshot
        screenshot_bytes = base64.b64decode(screenshot_b64)
        if elements:
            annotated_b64 = annotate_screenshot(screenshot_bytes, elements)
        else:
            annotated_b64 = screenshot_b64

        element_list = "\n".join(
            f"[{el['id']}] <{el['tag']}> \"{el['text']}\" at ({el['x']}, {el['y']})"
            for el in elements
        ) if elements else None

        vlm_t0 = time.perf_counter()
        action_plan = await asyncio.to_thread(self._call_vlm, transcript, annotated_b64, element_list)
        vlm_ms = (time.perf_counter() - vlm_t0) * 1_000

        if action_plan is None:
            return {"success": False, "summary": "VLM returned an unreadable response."}

        # Resolve element coordinates from SOM
        element_id = action_plan.get("element_id")
        if element_id and elements:
            matched = next((e for e in elements if e["id"] == element_id), None)
            if matched:
                action_plan["x"] = matched["x"]
                action_plan["y"] = matched["y"]

        total_ms = (time.perf_counter() - t0) * 1_000
        return {
            "success": True,
            "summary": action_plan.get("description", action_plan.get("action", "")),
            "execute_in_tab": True,   # ← tells server.py to send execute_action to extension
            "action_plan": action_plan,
            "latency": {"total_ms": round(total_ms, 1), "vlm_ms": round(vlm_ms, 1)},
        }
