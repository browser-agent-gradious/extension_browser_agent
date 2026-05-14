"""
Path: utils/context.py
MIGRATED for Chrome Extension.

BrowserContext no longer launches Playwright. Instead it is a lightweight
session store that maps tab_id (the Chrome tab acting as the "browser context")
to a simple session object holding conversation history.

The page object is gone — all page interactions now happen via content.js
injected into the user's real Chrome tab, orchestrated through the background
service worker. The backend only holds state (history, session_id).
"""

from __future__ import annotations
import logging
from dataclasses import dataclass, field
from typing import ClassVar, Any

logger = logging.getLogger(__name__)


@dataclass
class BrowserContext:
    """
    Lightweight session holder — no Playwright, no headless browser.
    session_id = Chrome tab ID (sent by extension on every WebSocket init message)
    """
    session_id: str
    history: list[str] = field(default_factory=list)

    # Class-level registry: session_id → BrowserContext
    _registry: ClassVar[dict[str, "BrowserContext"]] = {}

    @classmethod
    def get_or_create(cls, session_id: str) -> "BrowserContext":
        if session_id not in cls._registry:
            ctx = cls(session_id=session_id)
            cls._registry[session_id] = ctx
            logger.info("BrowserContext created | session=%s", session_id)
        return cls._registry[session_id]

    @classmethod
    def get(cls, session_id: str) -> "BrowserContext":
        ctx = cls._registry.get(session_id)
        if ctx is None:
            raise KeyError(f"No browser session found for id={session_id!r}")
        return ctx

    def close(self) -> None:
        self._registry.pop(self.session_id, None)
        logger.info("BrowserContext closed | session=%s", self.session_id)
