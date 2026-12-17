"""Read-only view of the QNAP self-updater's status for the web panel.

The updater (a separate container, see `updater.py`) writes status.json into its
own volume; the app mounts that volume read-only and only passes on a few short,
known fields, so nothing else written there can reach the browser.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

FIELDS = {
    "phase": "phase",
    "message": "message",
    "current": "current",
    "latest": "latest",
    "window": "window",
    "last_check_at": "lastCheckAt",
    "last_update_at": "lastUpdateAt",
    "next_check_at": "nextCheckAt",
    "updated_at": "updatedAt",
}
KEY_ID = re.compile(r"[0-9a-f]{16}")
MAX_BYTES = 64 * 1024
MAX_TEXT = 500


def read_update_status(path: Path | None) -> dict[str, Any]:
    """{"available": False} without an updater, otherwise its sanitized status."""

    if path is None:
        return {"available": False}
    try:
        with path.open("rb") as handle:
            raw = handle.read(MAX_BYTES + 1)
        data = json.loads(raw) if len(raw) <= MAX_BYTES else None
    except (OSError, ValueError):
        data = None
    if not isinstance(data, dict):
        return {"available": False}
    result: dict[str, Any] = {"available": True}
    for source, target in FIELDS.items():
        value = data.get(source)
        result[target] = value[:MAX_TEXT] if isinstance(value, str) else None
    auto = data.get("auto_update")
    result["autoUpdate"] = auto if isinstance(auto, bool) else None
    # ids of the keys this image accepts release signatures from (16 hex digits each)
    keys = data.get("keys")
    result["signingKeys"] = (
        [k for k in keys[:4] if isinstance(k, str) and KEY_ID.fullmatch(k)]
        if isinstance(keys, list)
        else []
    )
    return result
