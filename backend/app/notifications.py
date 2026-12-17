from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx

from .settings import Settings

logger = logging.getLogger(__name__)


class NotificationClient:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._tasks: set[asyncio.Task[None]] = set()

    def send(
        self,
        *,
        severity: str,
        category: str,
        title: str,
        message: str,
        deduplication_key: str,
        action_path: str | None = None,
    ) -> None:
        if not self.settings.platform_notifications_url:
            return
        payload: dict[str, object] = {
            "idempotencyKey": f"{deduplication_key}-{uuid4().hex[:8]}",
            "severity": severity,
            "category": category,
            "title": title,
            "message": message,
            "occurredAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "deduplicationKey": deduplication_key,
        }
        if action_path:
            payload["action"] = {"label": "Otwórz", "path": action_path}
        task = asyncio.create_task(self._deliver(payload))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _deliver(self, payload: dict[str, object]) -> None:
        url = self.settings.platform_notifications_url
        if not url:
            return
        token = self._read_service_token(self.settings.service_token_file)
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        async with httpx.AsyncClient(timeout=3.0) as client:
            for attempt in range(3):
                try:
                    response = await client.post(
                        url,
                        json=payload,
                        headers=headers,
                    )
                    response.raise_for_status()
                    return
                except httpx.HTTPError:
                    if attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
        logger.warning(
            "platform_notification_delivery_failed",
            extra={"event": "notification.failed"},
        )

    @staticmethod
    def _read_service_token(path: Path | None) -> str | None:
        if path is None:
            return None
        try:
            return path.read_text(encoding="utf-8").strip()
        except OSError:
            return None

    async def close(self) -> None:
        if self._tasks:
            await asyncio.wait(self._tasks, timeout=2.0)
