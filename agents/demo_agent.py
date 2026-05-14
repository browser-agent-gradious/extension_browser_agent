"""
Path: agents/demo_agent.py
Guided Demo Agent (Chrome Extension Edition).

MIGRATION NOTES vs Playwright version:

  REMOVED:
    - `from playwright.async_api import Page`
    - `page.goto(url, wait_until="domcontentloaded")`  → now `navigate` action sent to tab
    - `page.locator(selector).bounding_box()`          → resolved in content.js
    - `page.locator(selector).click()`                 → `click` action sent to tab
    - `inject_red_dot(page, cx, cy)`                   → content.js injectRedDot() handles it

  CHANGED:
    - execute() now yields step-by-step action dicts instead of awaiting Playwright calls.
    - server.py sends each action to content.js and waits for confirmation before next step.
    - The `wait_until="domcontentloaded"` reliability is replaced by a configurable step delay.

  KEPT IDENTICAL:
    - STEPS list structure (action, selector, url, message)
    - Step-by-step sequencing logic
    - Error handling and logging
"""

from __future__ import annotations
import asyncio
import logging
from dataclasses import dataclass
from typing import Any, AsyncIterator

from utils.context import BrowserContext

logger = logging.getLogger(__name__)

START_URL = "https://github.com"
WAIT_TIME = 1.0  # seconds between steps (replaces playwright wait + domcontentloaded)

STEPS: list[dict] = [
    {"action": "goto",  "url": START_URL, "message": "🚀 Starting the demo — navigating to GitHub..."},
    {"action": "click", "selector": "xpath=/html/body/div[1]/div[2]/react-partial[2]/div/header/div/div[3]/div[3]/button", "message": "👤 Opening the user menu in the top-right corner..."},
    {"action": "click", "selector": 'a[href="/settings/profile"]', "message": "⚙️ Navigating to Settings..."},
    {"action": "click", "selector": 'a[href="/settings/apps"]', "message": "🔧 Opening the Integrations section..."},
    {"action": "click", "selector": '//*[@id="personal-access-tokens-menu-item"]', "message": "🔑 Clicking Personal Access Tokens..."},
    {"action": "click", "selector": 'a[href="/settings/tokens"]', "message": "📋 Entering the Personal Access Tokens page..."},
    {"action": "message_only", "message": "✅ We have reached the Personal Access Tokens page! Demo complete."},
]


@dataclass
class DemoAgent:
    context: BrowserContext

    async def execute(self) -> dict[str, Any]:
        """
        CHANGED: Returns a list of step actions for server.py to dispatch one-by-one.
        Each step is sent to content.js and awaited before proceeding.
        """
        step_actions = []
        for i, step in enumerate(STEPS, start=1):
            action = step.get("action", "click")
            message = step.get("message", "")
            logger.info(f"[Step {i}] {message}")

            if action == "goto":
                step_actions.append({
                    "step": i,
                    "message": message,
                    "action_type": "navigate",
                    "action": {"action": "navigate", "text": step["url"], "description": message},
                    "wait_ms": int(WAIT_TIME * 1000),
                })
            elif action == "click":
                step_actions.append({
                    "step": i,
                    "message": message,
                    "action_type": "selector_click",
                    # CHANGED: Pass CSS/XPath selector — content.js resolves it to element + coords
                    "selector": step["selector"],
                    "action": {"action": "selector_click", "selector": step["selector"], "description": message},
                    "wait_ms": int(WAIT_TIME * 1000),
                })
            elif action == "message_only":
                step_actions.append({
                    "step": i,
                    "message": message,
                    "action_type": "message_only",
                    "action": None,
                    "wait_ms": 0,
                })

        return {
            "success": True,
            "summary": "Demo steps dispatched",
            "demo_steps": step_actions,   # ← server.py iterates these and sends to extension
        }
